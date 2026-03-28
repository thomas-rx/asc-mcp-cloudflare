import { importPKCS8, SignJWT } from "jose";

const DEFAULT_API_BASE_URL = "https://api.appstoreconnect.apple.com";
const DEFAULT_TOKEN_AUDIENCE = "appstoreconnect-v1";
const TOKEN_TTL_SECONDS = 10 * 60;
const TOKEN_REFRESH_SKEW_MS = 60 * 1000;

type ScalarQueryValue = boolean | number | string;
type QueryValue = ScalarQueryValue | ScalarQueryValue[] | undefined;

type JsonApiLinkage = {
	id: string;
	type: string;
};

type JsonApiRelationship =
	| {
			data?: JsonApiLinkage | JsonApiLinkage[] | null;
	  }
	| undefined;

export type JsonApiResource<TAttributes = Record<string, unknown>> = {
	attributes?: TAttributes;
	id: string;
	relationships?: Record<string, JsonApiRelationship>;
	type: string;
};

export type JsonApiDocument<TAttributes = Record<string, unknown>> = {
	data: JsonApiResource<TAttributes> | JsonApiResource<TAttributes>[];
	errors?: unknown;
	included?: JsonApiResource[];
	links?: {
		next?: string;
		self?: string;
	};
	meta?: unknown;
};

export interface AscWorkerEnv {
	ASC_API_BASE_URL?: string;
	ASC_ISSUER_ID?: string;
	ASC_KEY_ID?: string;
	ASC_PRIVATE_KEY?: string;
	ASC_PRIVATE_KEY_B64?: string;
	ASC_TOKEN_AUDIENCE?: string;
}

export class AscApiError extends Error {
	constructor(
		message: string,
		readonly body: unknown,
		readonly method: string,
		readonly status: number,
		readonly url: string,
	) {
		super(message);
		this.name = "AscApiError";
	}
}

type TokenCache = {
	cacheKey: string;
	expiresAt: number;
	privateKey: CryptoKey;
	token: string;
};

let tokenCache: TokenCache | null = null;

function requiredSecret(name: keyof AscWorkerEnv, value: string | undefined): string {
	const trimmed = value?.trim();
	if (!trimmed) {
		throw new Error(`Missing required Worker secret: ${name}`);
	}
	return trimmed;
}

function decodeBase64(value: string): string {
	const binary = atob(value);
	const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
	return new TextDecoder().decode(bytes);
}

function normalizePrivateKey(env: AscWorkerEnv): string {
	const rawValue = env.ASC_PRIVATE_KEY_B64
		? decodeBase64(env.ASC_PRIVATE_KEY_B64.trim())
		: requiredSecret("ASC_PRIVATE_KEY", env.ASC_PRIVATE_KEY);
	const normalized = rawValue.replace(/\\n/g, "\n").trim();
	if (!normalized.includes("BEGIN PRIVATE KEY")) {
		throw new Error(
			"ASC_PRIVATE_KEY must be a PKCS#8 PEM key, or ASC_PRIVATE_KEY_B64 must decode to that PEM content.",
		);
	}
	return normalized;
}

function normalizeQueryValue(value: QueryValue): string | null {
	if (value === undefined) {
		return null;
	}
	if (Array.isArray(value)) {
		if (value.length === 0) {
			return null;
		}
		return value.map((entry) => String(entry)).join(",");
	}
	return String(value);
}

function buildUrl(
	baseUrl: string,
	path: string,
	query: Record<string, QueryValue> | undefined,
	nextUrl: string | undefined,
): URL {
	if (nextUrl) {
		const url = new URL(nextUrl);
		const expectedOrigin = new URL(baseUrl).origin;
		if (url.origin !== expectedOrigin) {
			throw new Error(`nextUrl must use ${expectedOrigin}`);
		}
		return url;
	}

	if (!path.startsWith("/")) {
		throw new Error("path must start with '/'");
	}

	const url = new URL(path, baseUrl);
	for (const [key, value] of Object.entries(query ?? {})) {
		const normalized = normalizeQueryValue(value);
		if (normalized === null) {
			continue;
		}
		url.searchParams.set(key, normalized);
	}
	return url;
}

async function getPrivateKey(env: AscWorkerEnv): Promise<CryptoKey> {
	const cacheKey = [
		requiredSecret("ASC_KEY_ID", env.ASC_KEY_ID),
		requiredSecret("ASC_ISSUER_ID", env.ASC_ISSUER_ID),
		env.ASC_PRIVATE_KEY_B64?.trim() ?? normalizePrivateKey(env),
	].join(":");

	if (tokenCache?.cacheKey === cacheKey) {
		return tokenCache.privateKey;
	}

	const privateKey = await importPKCS8(normalizePrivateKey(env), "ES256");
	if (tokenCache?.cacheKey === cacheKey) {
		tokenCache.privateKey = privateKey;
		return privateKey;
	}

	tokenCache = {
		cacheKey,
		expiresAt: 0,
		privateKey,
		token: "",
	};
	return privateKey;
}

async function getBearerToken(env: AscWorkerEnv): Promise<string> {
	const keyID = requiredSecret("ASC_KEY_ID", env.ASC_KEY_ID);
	const issuerID = requiredSecret("ASC_ISSUER_ID", env.ASC_ISSUER_ID);
	const privateKey = await getPrivateKey(env);
	const cacheKey = [
		keyID,
		issuerID,
		env.ASC_PRIVATE_KEY_B64?.trim() ?? normalizePrivateKey(env),
	].join(":");

	if (
		tokenCache?.cacheKey === cacheKey &&
		tokenCache.token &&
		tokenCache.expiresAt > Date.now() + TOKEN_REFRESH_SKEW_MS
	) {
		return tokenCache.token;
	}

	const now = Math.floor(Date.now() / 1000);
	const token = await new SignJWT({})
		.setProtectedHeader({ alg: "ES256", kid: keyID, typ: "JWT" })
		.setIssuedAt(now)
		.setIssuer(issuerID)
		.setAudience(env.ASC_TOKEN_AUDIENCE?.trim() || DEFAULT_TOKEN_AUDIENCE)
		.setExpirationTime(now + TOKEN_TTL_SECONDS)
		.sign(privateKey);

	tokenCache = {
		cacheKey,
		expiresAt: (now + TOKEN_TTL_SECONDS) * 1000,
		privateKey,
		token,
	};
	return token;
}

async function parseResponseBody(response: Response): Promise<unknown> {
	const text = await response.text();
	if (!text) {
		return null;
	}
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

export function getNextUrl(document: unknown): string | null {
	if (
		document &&
		typeof document === "object" &&
		"links" in document &&
		document.links &&
		typeof document.links === "object" &&
		"next" in document.links &&
		typeof document.links.next === "string"
	) {
		return document.links.next;
	}
	return null;
}

export function getSingleRelationshipId(relationship: JsonApiRelationship): string | null {
	if (!relationship?.data || Array.isArray(relationship.data)) {
		return null;
	}
	return relationship.data.id;
}

export function getIncludedResourceMap(
	document: { included?: JsonApiResource[] } | null | undefined,
	type: string,
): Map<string, JsonApiResource> {
	const resources = (document?.included ?? []).filter((resource) => resource.type === type);
	return new Map(resources.map((resource) => [resource.id, resource]));
}

export function isConfigured(env: AscWorkerEnv): boolean {
	return Boolean(
		env.ASC_KEY_ID && env.ASC_ISSUER_ID && (env.ASC_PRIVATE_KEY || env.ASC_PRIVATE_KEY_B64),
	);
}

export class AppStoreConnectClient {
	private readonly baseUrl: string;

	constructor(private readonly env: AscWorkerEnv) {
		this.baseUrl = env.ASC_API_BASE_URL?.trim() || DEFAULT_API_BASE_URL;
	}

	async validateCredentials(): Promise<JsonApiDocument> {
		return this.request("GET", "/v1/apps", {
			query: {
				limit: 1,
			},
		});
	}

	async getApp(appId: string): Promise<JsonApiDocument> {
		return this.request("GET", `/v1/apps/${appId}`);
	}

	async findApps(params: {
		bundleIds?: string[];
		limit?: number;
		names?: string[];
		nextUrl?: string;
		skus?: string[];
		sort?: string;
	}): Promise<JsonApiDocument> {
		return this.request("GET", "/v1/apps", {
			nextUrl: params.nextUrl,
			query: {
				"filter[bundleId]": params.bundleIds,
				"filter[name]": params.names,
				"filter[sku]": params.skus,
				limit: params.limit,
				sort: params.sort,
			},
		});
	}

	async listAppStoreVersions(params: {
		appId: string;
		limit?: number;
		nextUrl?: string;
		platforms?: string[];
		states?: string[];
		versionStrings?: string[];
	}): Promise<JsonApiDocument> {
		return this.request("GET", `/v1/apps/${params.appId}/appStoreVersions`, {
			nextUrl: params.nextUrl,
			query: {
				"filter[appStoreState]": params.states,
				"filter[platform]": params.platforms,
				"filter[versionString]": params.versionStrings,
				limit: params.limit,
			},
		});
	}

	async listBetaGroups(params: {
		appId: string;
		isInternalGroup?: boolean;
		limit?: number;
		nextUrl?: string;
	}): Promise<JsonApiDocument> {
		return this.request("GET", `/v1/apps/${params.appId}/betaGroups`, {
			nextUrl: params.nextUrl,
			query: {
				"filter[isInternalGroup]": params.isInternalGroup,
				limit: params.limit,
			},
		});
	}

	async listBuilds(params: {
		appId: string;
		buildNumber?: string;
		limit?: number;
		marketingVersion?: string;
		nextUrl?: string;
		platforms?: string[];
		processingStates?: string[];
		sort?: string;
	}): Promise<JsonApiDocument> {
		const preReleaseVersionIds =
			params.marketingVersion && !params.nextUrl
				? await this.resolvePreReleaseVersionIds(
						params.appId,
						params.marketingVersion,
						params.platforms?.[0],
					)
				: [];

		if (params.marketingVersion && !params.nextUrl && preReleaseVersionIds.length === 0) {
			return {
				data: [],
				links: {},
			};
		}

		return this.request("GET", "/v1/builds", {
			nextUrl: params.nextUrl,
			query: {
				"filter[app]": params.appId,
				"filter[preReleaseVersion]":
					preReleaseVersionIds.length > 0 ? preReleaseVersionIds : undefined,
				"filter[preReleaseVersion.platform]": params.platforms,
				"filter[processingState]": params.processingStates,
				"filter[version]": params.buildNumber,
				include: "preReleaseVersion",
				limit: params.limit,
				sort: params.sort,
			},
		});
	}

	async listReviewSubmissions(params: {
		appId: string;
		limit?: number;
		nextUrl?: string;
		platforms?: string[];
		states?: string[];
	}): Promise<JsonApiDocument> {
		return this.request("GET", "/v1/reviewSubmissions", {
			nextUrl: params.nextUrl,
			query: {
				"filter[app]": params.appId,
				"filter[platform]": params.platforms,
				"filter[state]": params.states,
				include: "appStoreVersionForReview",
				limit: params.limit,
			},
		});
	}

	async request(
		method: "DELETE" | "GET" | "PATCH" | "POST",
		path: string,
		options?: {
			body?: unknown;
			nextUrl?: string;
			query?: Record<string, QueryValue>;
		},
	): Promise<JsonApiDocument> {
		const url = buildUrl(this.baseUrl, path, options?.query, options?.nextUrl);
		const token = await getBearerToken(this.env);
		const response = await fetch(url, {
			body: options?.body ? JSON.stringify(options.body) : undefined,
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				...(options?.body ? { "Content-Type": "application/json" } : {}),
			},
			method,
		});

		const payload = await parseResponseBody(response);
		if (!response.ok) {
			throw new AscApiError(
				`App Store Connect request failed with ${response.status}`,
				payload,
				method,
				response.status,
				url.toString(),
			);
		}

		return (payload ?? { data: [] }) as JsonApiDocument;
	}

	private async resolvePreReleaseVersionIds(
		appId: string,
		marketingVersion: string,
		platform?: string,
	): Promise<string[]> {
		const response = await this.request("GET", "/v1/preReleaseVersions", {
			query: {
				"filter[app]": appId,
				"filter[platform]": platform,
				"filter[version]": marketingVersion,
				limit: 200,
			},
		});

		if (!Array.isArray(response.data)) {
			return [];
		}

		return response.data
			.filter((resource) => resource.attributes?.version === marketingVersion)
			.map((resource) => resource.id)
			.filter(Boolean);
	}
}

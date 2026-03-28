import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";

import {
	AppStoreConnectClient,
	AscApiError,
	type AscWorkerEnv,
	getIncludedResourceMap,
	getNextUrl,
	getSingleRelationshipId,
	isConfigured,
	type JsonApiDocument,
	type JsonApiResource,
} from "./asc-client";

const PACKAGE_VERSION = "0.1.0";
const MAX_PAGE_LIMIT = 200;
const DEFAULT_PAGE_LIMIT = 50;
const DEFAULT_STATUS_LIMIT = 10;
const PLATFORMS = ["IOS", "MAC_OS", "TV_OS", "VISION_OS"] as const;
const PROCESSING_STATES = ["VALID", "PROCESSING", "FAILED", "INVALID"] as const;
const APP_SORTS = ["name", "-name", "bundleId", "-bundleId"] as const;
const BUILD_SORTS = ["uploadedDate", "-uploadedDate"] as const;
const HTTP_METHODS = ["GET", "POST", "PATCH", "DELETE"] as const;

const limitSchema = z.number().int().min(1).max(MAX_PAGE_LIMIT).optional();
const nextUrlSchema = z
	.string()
	.url()
	.optional()
	.describe("A links.next URL returned by a previous tool call.");
const platformArraySchema = z.array(z.enum(PLATFORMS)).min(1).optional();
const stringArraySchema = z.array(z.string().min(1)).min(1).optional();
const recordValueSchema = z.union([
	z.boolean(),
	z.number(),
	z.string(),
	z.array(z.union([z.boolean(), z.number(), z.string()])),
]);

function textResult(payload: unknown) {
	return {
		content: [
			{
				text: JSON.stringify(payload, null, 2),
				type: "text" as const,
			},
		],
	};
}

function errorResult(error: unknown) {
	if (error instanceof AscApiError) {
		return {
			content: [
				{
					text: JSON.stringify(
						{
							error: error.message,
							method: error.method,
							status: error.status,
							url: error.url,
							body: error.body,
						},
						null,
						2,
					),
					type: "text" as const,
				},
			],
			isError: true,
		};
	}

	return {
		content: [
			{
				text: JSON.stringify(
					{
						error: error instanceof Error ? error.message : "Unknown error",
					},
					null,
					2,
				),
				type: "text" as const,
			},
		],
		isError: true,
	};
}

function withErrors<TArgs>(handler: (args: TArgs) => Promise<unknown>) {
	return async (args: TArgs) => {
		try {
			return textResult(await handler(args));
		} catch (error) {
			return errorResult(error);
		}
	};
}

function asArray<TAttributes>(
	document: JsonApiDocument<TAttributes>,
): JsonApiResource<TAttributes>[] {
	return Array.isArray(document.data) ? document.data : [document.data];
}

function simplifyApps(document: JsonApiDocument) {
	return {
		apps: asArray(document).map((resource) => ({
			bundleId: resource.attributes?.bundleId ?? null,
			id: resource.id,
			name: resource.attributes?.name ?? null,
			primaryLocale: resource.attributes?.primaryLocale ?? null,
			sku: resource.attributes?.sku ?? null,
		})),
		nextUrl: getNextUrl(document),
	};
}

function simplifyBuilds(document: JsonApiDocument) {
	const preReleaseVersions = getIncludedResourceMap(document, "preReleaseVersions");
	return {
		builds: asArray(document).map((resource) => {
			const preReleaseVersionId = getSingleRelationshipId(
				resource.relationships?.preReleaseVersion,
			);
			const preReleaseVersion = preReleaseVersionId
				? preReleaseVersions.get(preReleaseVersionId)
				: null;
			return {
				buildNumber: resource.attributes?.version ?? null,
				expirationDate: resource.attributes?.expirationDate ?? null,
				expired: resource.attributes?.expired ?? false,
				id: resource.id,
				marketingVersion: preReleaseVersion?.attributes?.version ?? null,
				platform: preReleaseVersion?.attributes?.platform ?? null,
				preReleaseVersionId,
				processingState: resource.attributes?.processingState ?? null,
				uploadedDate: resource.attributes?.uploadedDate ?? null,
			};
		}),
		nextUrl: getNextUrl(document),
	};
}

function simplifyBetaGroups(document: JsonApiDocument) {
	return {
		groups: asArray(document).map((resource) => ({
			createdDate: resource.attributes?.createdDate ?? null,
			feedbackEnabled: resource.attributes?.feedbackEnabled ?? false,
			hasAccessToAllBuilds: resource.attributes?.hasAccessToAllBuilds ?? false,
			id: resource.id,
			isInternalGroup: resource.attributes?.isInternalGroup ?? false,
			name: resource.attributes?.name ?? null,
			publicLink: resource.attributes?.publicLink ?? null,
			publicLinkEnabled: resource.attributes?.publicLinkEnabled ?? false,
		})),
		nextUrl: getNextUrl(document),
	};
}

function simplifyAppStoreVersions(document: JsonApiDocument) {
	return {
		nextUrl: getNextUrl(document),
		versions: asArray(document).map((resource) => ({
			appStoreState: resource.attributes?.appStoreState ?? null,
			appVersionState: resource.attributes?.appVersionState ?? null,
			createdDate: resource.attributes?.createdDate ?? null,
			earliestReleaseDate: resource.attributes?.earliestReleaseDate ?? null,
			id: resource.id,
			platform: resource.attributes?.platform ?? null,
			releaseType: resource.attributes?.releaseType ?? null,
			versionString: resource.attributes?.versionString ?? null,
		})),
	};
}

function simplifyReviewSubmissions(document: JsonApiDocument) {
	const appStoreVersions = getIncludedResourceMap(document, "appStoreVersions");
	return {
		nextUrl: getNextUrl(document),
		submissions: asArray(document).map((resource) => {
			const appStoreVersionId = getSingleRelationshipId(
				resource.relationships?.appStoreVersionForReview,
			);
			const appStoreVersion = appStoreVersionId
				? appStoreVersions.get(appStoreVersionId)
				: null;
			return {
				appStoreVersionId,
				appStoreVersionString: appStoreVersion?.attributes?.versionString ?? null,
				id: resource.id,
				platform: resource.attributes?.platform ?? null,
				state: resource.attributes?.state ?? null,
				submittedDate: resource.attributes?.submittedDate ?? null,
			};
		}),
	};
}

function createServer(env: AscWorkerEnv) {
	const client = new AppStoreConnectClient(env);
	const server = new McpServer({
		name: "asc-cloudflare",
		version: PACKAGE_VERSION,
	});

	server.tool(
		"validate_credentials",
		"Verify that the Worker secrets can authenticate against App Store Connect.",
		{},
		withErrors(async () => {
			const response = await client.validateCredentials();
			return {
				configured: true,
				nextUrl: getNextUrl(response),
				ok: true,
				sampleAppCount: Array.isArray(response.data) ? response.data.length : 1,
			};
		}),
	);

	server.tool(
		"find_apps",
		"Find apps by bundle ID, exact name, or SKU. Use this before other tools when you do not already know the App Store Connect app ID.",
		{
			bundleIds: stringArraySchema.describe("Optional bundle IDs to filter by."),
			limit: limitSchema.describe(
				`Page size between 1 and ${MAX_PAGE_LIMIT}. Defaults to ${DEFAULT_PAGE_LIMIT}.`,
			),
			names: stringArraySchema.describe("Optional exact app names to filter by."),
			nextUrl: nextUrlSchema,
			skus: stringArraySchema.describe("Optional SKUs to filter by."),
			sort: z
				.enum(APP_SORTS)
				.optional()
				.describe("Sort by name or bundleId, ascending or descending."),
		},
		withErrors(async (args) => {
			const response = await client.findApps({
				bundleIds: args.bundleIds,
				limit: args.limit ?? DEFAULT_PAGE_LIMIT,
				names: args.names,
				nextUrl: args.nextUrl,
				skus: args.skus,
				sort: args.sort,
			});
			return simplifyApps(response);
		}),
	);

	server.tool(
		"list_builds",
		"List builds for an app, with exact marketing-version matching and optional processing-state filters.",
		{
			appId: z.string().min(1).describe("App Store Connect app ID."),
			buildNumber: z
				.string()
				.min(1)
				.optional()
				.describe("Optional build number filter (CFBundleVersion)."),
			limit: limitSchema.describe(
				`Page size between 1 and ${MAX_PAGE_LIMIT}. Defaults to ${DEFAULT_PAGE_LIMIT}.`,
			),
			marketingVersion: z
				.string()
				.min(1)
				.optional()
				.describe("Optional marketing version (CFBundleShortVersionString)."),
			nextUrl: nextUrlSchema,
			platforms: platformArraySchema.describe("Optional platform filter."),
			processingStates: z
				.array(z.enum(PROCESSING_STATES))
				.min(1)
				.optional()
				.describe("Optional processing-state filter."),
			sort: z
				.enum(BUILD_SORTS)
				.optional()
				.describe("Sort by uploaded date, ascending or descending."),
		},
		withErrors(async (args) => {
			const response = await client.listBuilds({
				appId: args.appId,
				buildNumber: args.buildNumber,
				limit: args.limit ?? DEFAULT_PAGE_LIMIT,
				marketingVersion: args.marketingVersion,
				nextUrl: args.nextUrl,
				platforms: args.platforms,
				processingStates: args.processingStates,
				sort: args.sort ?? "-uploadedDate",
			});
			return simplifyBuilds(response);
		}),
	);

	server.tool(
		"list_testflight_groups",
		"List TestFlight beta groups for an app.",
		{
			appId: z.string().min(1).describe("App Store Connect app ID."),
			isInternalGroup: z
				.boolean()
				.optional()
				.describe("Optional filter for internal or external groups."),
			limit: limitSchema.describe(
				`Page size between 1 and ${MAX_PAGE_LIMIT}. Defaults to ${DEFAULT_PAGE_LIMIT}.`,
			),
			nextUrl: nextUrlSchema,
		},
		withErrors(async (args) => {
			const response = await client.listBetaGroups({
				appId: args.appId,
				isInternalGroup: args.isInternalGroup,
				limit: args.limit ?? DEFAULT_PAGE_LIMIT,
				nextUrl: args.nextUrl,
			});
			return simplifyBetaGroups(response);
		}),
	);

	server.tool(
		"list_app_store_versions",
		"List App Store versions for an app, including review and release states.",
		{
			appId: z.string().min(1).describe("App Store Connect app ID."),
			limit: limitSchema.describe(
				`Page size between 1 and ${MAX_PAGE_LIMIT}. Defaults to ${DEFAULT_PAGE_LIMIT}.`,
			),
			nextUrl: nextUrlSchema,
			platforms: platformArraySchema.describe("Optional platform filter."),
			states: stringArraySchema.describe("Optional App Store state filter values."),
			versionStrings: stringArraySchema.describe("Optional exact version strings."),
		},
		withErrors(async (args) => {
			const response = await client.listAppStoreVersions({
				appId: args.appId,
				limit: args.limit ?? DEFAULT_PAGE_LIMIT,
				nextUrl: args.nextUrl,
				platforms: args.platforms,
				states: args.states,
				versionStrings: args.versionStrings,
			});
			return simplifyAppStoreVersions(response);
		}),
	);

	server.tool(
		"list_review_submissions",
		"List App Review submissions for an app, including the App Store version attached to each submission.",
		{
			appId: z.string().min(1).describe("App Store Connect app ID."),
			limit: limitSchema.describe(
				`Page size between 1 and ${MAX_PAGE_LIMIT}. Defaults to ${DEFAULT_PAGE_LIMIT}.`,
			),
			nextUrl: nextUrlSchema,
			platforms: platformArraySchema.describe("Optional platform filter."),
			states: stringArraySchema.describe("Optional review-submission state filter values."),
		},
		withErrors(async (args) => {
			const response = await client.listReviewSubmissions({
				appId: args.appId,
				limit: args.limit ?? DEFAULT_PAGE_LIMIT,
				nextUrl: args.nextUrl,
				platforms: args.platforms,
				states: args.states,
			});
			return simplifyReviewSubmissions(response);
		}),
	);

	server.tool(
		"get_release_status",
		"Fetch a compact release-oriented status snapshot for an app: app identity, recent App Store versions, recent builds, beta groups, and recent review submissions.",
		{
			appId: z.string().min(1).describe("App Store Connect app ID."),
			marketingVersion: z
				.string()
				.min(1)
				.optional()
				.describe("Optional exact marketing version to focus the snapshot."),
			platform: z
				.enum(PLATFORMS)
				.optional()
				.describe("Optional platform focus for the snapshot."),
		},
		withErrors(async (args) => {
			const platformList = args.platform ? [args.platform] : undefined;
			const [app, versions, builds, groups, submissions] = await Promise.all([
				client.getApp(args.appId),
				client.listAppStoreVersions({
					appId: args.appId,
					limit: DEFAULT_STATUS_LIMIT,
					platforms: platformList,
					versionStrings: args.marketingVersion ? [args.marketingVersion] : undefined,
				}),
				client.listBuilds({
					appId: args.appId,
					limit: DEFAULT_STATUS_LIMIT,
					marketingVersion: args.marketingVersion,
					platforms: platformList,
					sort: "-uploadedDate",
				}),
				client.listBetaGroups({
					appId: args.appId,
					limit: DEFAULT_STATUS_LIMIT,
				}),
				client.listReviewSubmissions({
					appId: args.appId,
					limit: DEFAULT_STATUS_LIMIT,
					platforms: platformList,
				}),
			]);

			const appResource = Array.isArray(app.data) ? app.data[0] : app.data;
			return {
				app: {
					bundleId: appResource.attributes?.bundleId ?? null,
					id: appResource.id,
					name: appResource.attributes?.name ?? null,
					primaryLocale: appResource.attributes?.primaryLocale ?? null,
					sku: appResource.attributes?.sku ?? null,
				},
				builds: simplifyBuilds(builds).builds,
				focus: {
					marketingVersion: args.marketingVersion ?? null,
					platform: args.platform ?? null,
				},
				nextUrls: {
					builds: getNextUrl(builds),
					reviewSubmissions: getNextUrl(submissions),
					testflightGroups: getNextUrl(groups),
					versions: getNextUrl(versions),
				},
				reviewSubmissions: simplifyReviewSubmissions(submissions).submissions,
				testflightGroups: simplifyBetaGroups(groups).groups,
				versions: simplifyAppStoreVersions(versions).versions,
			};
		}),
	);

	server.tool(
		"app_store_connect_request",
		"Advanced escape hatch for App Store Connect endpoints not covered by the focused tools. Prefer the dedicated tools first.",
		{
			body: z
				.record(z.string(), z.unknown())
				.optional()
				.describe("Optional JSON body for POST or PATCH requests."),
			method: z.enum(HTTP_METHODS).describe("HTTP method."),
			path: z
				.string()
				.min(1)
				.refine((value) => value.startsWith("/v1/") || value.startsWith("/v2/"), {
					message: "path must start with /v1/ or /v2/",
				})
				.describe("Absolute App Store Connect API path."),
			query: z
				.record(z.string(), recordValueSchema)
				.optional()
				.describe("Optional query values. Arrays are joined as comma-separated filters."),
		},
		withErrors(async (args) => {
			return client.request(args.method, args.path, {
				body: args.body,
				query: args.query,
			});
		}),
	);

	return server;
}

export default {
	async fetch(request: Request, env: AscWorkerEnv, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/") {
			return Response.json({
				configured: isConfigured(env),
				name: "asc-mcp-cloudflare",
				repo: "local",
				transport: "streamable-http",
				version: PACKAGE_VERSION,
			});
		}

		const handler = createMcpHandler(createServer(env), {
			route: "/mcp",
		});
		return handler(request, env, ctx);
	},
};

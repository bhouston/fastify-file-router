import type { Ajv } from 'ajv';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { FastifyInstance, FastifyReply, FastifyRequest, FastifySchema, LogLevel } from 'fastify';
import pLimit, { type LimitFunction } from 'p-limit';
import type { z } from 'zod';
import { formatJsonSchemaError, formatZodError, isZodSchema, type SchemaTypeIndicators } from './defineRouteZod.js';
import type { FileRouteConvention } from './FastifyFileRouterOptions.js';
import { toHttpMethod, toRouteNextStyle, toRoutePaths, toRouteRemixStyle } from './routeConverter.js';
import { loadRouteModule } from './routeLoader.js';
import type { RouteHandler, RouteModule, RouteSchema } from './types.js';

type TaskExecutor = () => Promise<TaskExecutor[]>;
type JsonSchemaErrorEntry = { instancePath: string; message?: string };

type RouteRegistrationProfileEntry = {
  filePath: string;
  method: string;
  url: string;
  importMs: number;
  prepareMs: number;
  registerMs: number;
  totalMs: number;
};

type DirectoryScanProfileEntry = {
  dirPath: string;
  readdirMs: number;
  entryCount: number;
};

type RouteRegistrationProfiling = {
  enabled: boolean;
  routes: RouteRegistrationProfileEntry[];
  directories: DirectoryScanProfileEntry[];
};

export type RouteRegistrationRuntimeContext = {
  maxConcurrentTasks: number;
  taskLimit: LimitFunction;
  profiling: RouteRegistrationProfiling;
  getAjv: () => Promise<Ajv | undefined>;
};

export function createRouteRegistrationRuntimeContext(options?: {
  maxConcurrentTasks?: number;
  profiling?: {
    enabled?: boolean;
    logIndividualRoutes?: boolean;
    slowestRoutesCount?: number;
  };
}): RouteRegistrationRuntimeContext {
  const maxConcurrentTasks = options?.maxConcurrentTasks ?? 64;
  let ajvPromise: Promise<Ajv | undefined> | undefined;

  return {
    maxConcurrentTasks,
    taskLimit: pLimit(maxConcurrentTasks),
    profiling: {
      enabled: options?.profiling?.enabled ?? false,
      routes: [],
      directories: [],
    },
    getAjv: async () => {
      if (ajvPromise) {
        return ajvPromise;
      }
      ajvPromise = (async () => {
        try {
          const ajvModule = await import('ajv');
          const AjvCtor = ajvModule.default as unknown as new (options?: {
            allErrors?: boolean;
            coerceTypes?: boolean | 'array';
            useDefaults?: boolean;
          }) => Ajv;
          return new AjvCtor({ allErrors: true, coerceTypes: true, useDefaults: true });
        } catch {
          return;
        }
      })();
      return ajvPromise;
    },
  };
}

async function executeTaskQueue(seedTasks: TaskExecutor[], limit: LimitFunction): Promise<void> {
  const queue: TaskExecutor[] = [...seedTasks];
  const inFlight = new Set<Promise<void>>();

  const launch = (task: TaskExecutor): void => {
    const runPromise = limit(async () => {
      const followUpTasks = await task();
      if (followUpTasks.length > 0) {
        queue.push(...followUpTasks);
      }
    }).finally(() => {
      inFlight.delete(runPromise);
    });
    inFlight.add(runPromise);
  };

  while (queue.length > 0 || inFlight.size > 0) {
    while (queue.length > 0) {
      const task = queue.shift();
      if (task) {
        launch(task);
      }
    }
    if (inFlight.size > 0) {
      await Promise.race(inFlight);
    }
  }
}

/**
 * Parses a filename into its components: route segments, method, and extension.
 * @param fileName - The filename to parse
 * @param extensions - Valid file extensions
 * @param fullPath - The full path to the file (for error messages)
 * @returns Object with routeSegments, method, and extension, or null if invalid
 */
export function parseFileName(
  fileName: string,
  extensions: string[],
  fullPath: string,
): { routeSegments: string[]; method: string; extension: string } | null {
  // Replace [.] with a placeholder that doesn't contain dots
  // Since [.] represents a literal dot in the route, we replace it before splitting
  const placeholder = '__LITERAL_DOT__';

  // Replace [.] with placeholder (no dots in placeholder to avoid splitting issues)
  const fileNameWithPlaceholder = fileName
    .replace(/\?\[[^\]]*\]/g, (block) => block.replaceAll('.', '\0'))
    .replace(/\[\.\]/g, placeholder);

  // Split by dots - the placeholder will be part of a segment
  const segments = fileNameWithPlaceholder.split('.').map((segment) => segment.replaceAll('\0', '.'));

  // Check segment count first
  if (segments.length < 2) {
    throw new Error(
      `Invalid file name "${fileName}" in file ${fullPath}, must have at least 2 segments separated by a dot`,
    );
  }

  // Process segments: split segments that contain the placeholder and restore [.]
  const processedSegments: string[] = [];
  for (const seg of segments) {
    if (seg === placeholder) {
      // Standalone placeholder segment
      processedSegments.push('[.]');
    } else if (seg.includes(placeholder)) {
      // Segment contains placeholder - split it
      const parts = seg.split(placeholder);
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part) {
          processedSegments.push(part);
        }
        // Add [.] between parts (but not after the last part)
        if (i < parts.length - 1) {
          processedSegments.push('[.]');
        }
      }
    } else if (seg) {
      // Regular segment (filter out empty strings)
      processedSegments.push(seg);
    }
  }

  const extensionSegment = `.${processedSegments[processedSegments.length - 1]}`;
  const methodSegment = processedSegments[processedSegments.length - 2];
  const routeSegments = processedSegments.slice(0, -2);

  if (!extensions.includes(extensionSegment)) {
    return null;
  }

  // get next to last segment as method
  if (!methodSegment) {
    throw new Error(`Invalid file name "${fileName}" in file ${fullPath}, method segment is missing`);
  }

  return {
    routeSegments,
    method: methodSegment,
    extension: extensionSegment,
  };
}

/**
 * Converts route segments to a route path based on the convention.
 * @param segments - Array of route segments
 * @param convention - The route convention to use ('remix' or 'next')
 * @param fullPath - The full path to the file (for error messages)
 * @returns The converted route path
 */
export function convertRoutePath(segments: string[], convention: FileRouteConvention, fullPath: string): string {
  if (convention === 'remix') {
    return toRouteRemixStyle(segments, fullPath);
  }
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- JavaScript callers can pass any string
  if (convention === 'next') {
    return toRouteNextStyle(segments, fullPath);
  }
  throw new Error(`Invalid convention "${String(convention)}"`);
}

/**
 * Builds the full URL path from route path and mount point.
 * @param routePath - The route path
 * @param mount - The mount point
 * @returns The full URL path
 * @ensures result.startsWith('/')
 * @ensures mount !== '/' || routePath.startsWith('/') || result === '/' + routePath
 */
export function buildUrl(routePath: string, mount: string): string {
  let url = routePath;
  // Remove leading slash from routePath to avoid double slashes
  if (url.startsWith('/')) {
    url = url.substring(1);
  }
  // add mount if present
  if (mount !== '/') {
    url = `${mount}/${url}`;
  }
  // add preceding '/' if missing
  if (!url.startsWith('/')) {
    url = `/${url}`;
  }
  return url;
}

/**
 * Returns true if a directory segment is a route group (parenthesized).
 * Route groups like (auth) or (marketing) are used for organization only and do not appear in the URL.
 * @param segment - A single path segment (directory name)
 * @ensures !result || segment.length >= 2
 * @ensures result === (segment.startsWith('(') && segment.endsWith(')'))
 */
export function isRouteGroupSegment(segment: string): boolean {
  return segment.length >= 2 && segment.startsWith('(') && segment.endsWith(')');
}

/**
 * Checks if a file should be excluded based on exclude patterns.
 * @param fileName - The filename to check
 * @param excludePatterns - Array of regex patterns to match against
 * @returns The matching exclude pattern, or undefined if not excluded
 */
export function shouldExcludeFile(fileName: string, excludePatterns: RegExp[]): RegExp | undefined {
  for (const pattern of excludePatterns) {
    if (pattern.test(fileName)) {
      return pattern;
    }
  }
  return;
}

/**
 * Extracts parameter names from a route path.
 * @param routePath - The route path (e.g., '/files/:oid' or '/users/:id/posts/:postId')
 * @returns Array of parameter names, or empty array if route contains wildcard
 */
export function extractRouteParams(routePath: string): string[] {
  // Skip validation for wildcard routes
  if (routePath.includes('*')) {
    return [];
  }

  // Extract parameter names using regex to match :paramName patterns
  // Stop at dots (.) since [.] ends a parameter and starts a literal segment
  // e.g., /:assetName.glb should extract 'assetName', not 'assetName.glb'
  const paramRegex = /:([^/.(]+)(?:\([^)]*\))?/g;
  const params: string[] = [];
  const matches = routePath.matchAll(paramRegex);

  for (const match of matches) {
    if (match[1]) {
      params.push(match[1]);
    }
  }

  return params;
}

/**
 * Extracts property names from a JSON Schema params object.
 * @param schema - The JSON Schema params object
 * @returns Array of property names
 */
export function extractJsonSchemaParams(schema: unknown): string[] {
  if (!schema || typeof schema !== 'object') {
    return [];
  }

  const schemaObj = schema as Record<string, unknown>;
  const properties = schemaObj.properties;

  if (!properties || typeof properties !== 'object') {
    return [];
  }

  return Object.keys(properties);
}

/**
 * Extracts property names from a Zod object schema.
 * @param zodSchema - The Zod schema
 * @returns Array of property names
 */
export function extractZodSchemaParams(zodSchema: z.ZodType): string[] {
  // Check if it's a ZodObject by checking for shape property
  // ZodObject has a shape property in its _def
  const def = zodSchema.def as { shape?: Record<string, z.ZodType> } | undefined;

  if (!def || !('shape' in def)) {
    return [];
  }

  const shape = def.shape;
  if (!shape || typeof shape !== 'object') {
    return [];
  }

  return Object.keys(shape);
}

/**
 * Validates that param schema properties match route path parameters.
 * @param routePath - The route path
 * @param paramsSchema - The params schema (JSON Schema or Zod)
 * @param schemaType - The type of schema ('zod' | 'json' | undefined)
 * @param fullPath - The full path to the route file (for error messages)
 * @throws Error if schema properties don't match route parameters
 */
export function validateParamsSchema(
  routePath: string,
  paramsSchema: unknown,
  schemaType: 'zod' | 'json' | undefined,
  fullPath: string,
): void {
  // Skip validation if no params schema
  if (!paramsSchema) {
    return;
  }

  // Extract route parameters
  const routeParams = extractRouteParams(routePath);

  // Skip validation for wildcard routes (already handled in extractRouteParams)
  if (routePath.includes('*')) {
    return;
  }

  // Extract schema properties based on schema type
  let schemaParams: string[] = [];
  if (schemaType === 'zod' && isZodSchema(paramsSchema)) {
    schemaParams = extractZodSchemaParams(paramsSchema);
  } else if (schemaType === 'json') {
    schemaParams = extractJsonSchemaParams(paramsSchema);
  } else if (schemaType === undefined) {
    // Try to detect schema type
    if (isZodSchema(paramsSchema)) {
      schemaParams = extractZodSchemaParams(paramsSchema);
    } else {
      schemaParams = extractJsonSchemaParams(paramsSchema);
    }
  }

  // If schema has no properties, skip validation
  if (schemaParams.length === 0) {
    return;
  }

  // Check that all schema properties exist in route parameters
  const missingInRoute = schemaParams.filter((param) => !routeParams.includes(param));

  if (missingInRoute.length > 0) {
    throw new Error(
      `Parameter schema mismatch in file ${fullPath}\n` +
        `  Route path: ${routePath}\n` +
        `  Schema defines parameter(s): ${schemaParams.join(', ')}\n` +
        `  But route path only has parameter(s): ${routeParams.length > 0 ? routeParams.join(', ') : 'none'}\n` +
        `  Missing in route path: ${missingInRoute.join(', ')}`,
    );
  }
}

/**
 * Registers routes from a directory recursively.
 * @param fastify - The Fastify instance
 * @param mount - The mount point for routes
 * @param extensions - Valid file extensions
 * @param convention - The route convention to use
 * @param logLevel - The log level for messages
 * @param excludePatterns - Patterns for files to exclude
 * @param dir - The directory to scan
 * @param baseRootDir - The base root directory for calculating route paths
 */
export async function registerRoutes(
  fastify: FastifyInstance,
  mount: string,
  extensions: string[],
  convention: FileRouteConvention,
  logLevel: LogLevel,
  excludePatterns: RegExp[],
  dir: string,
  baseRootDir: string,
  logRoutes: boolean = false,
  zodResponseValidation: boolean = false,
  runtimeContext?: RouteRegistrationRuntimeContext,
): Promise<void> {
  const context =
    runtimeContext ??
    createRouteRegistrationRuntimeContext({
      maxConcurrentTasks: 64,
      profiling: { enabled: false },
    });

  const createDirectoryScanTask = (directoryPath: string): TaskExecutor => {
    return async () => {
      const readStart = performance.now();
      const dirents = await fs.readdir(directoryPath, { withFileTypes: true });
      const readdirMs = performance.now() - readStart;
      if (context.profiling.enabled) {
        context.profiling.directories.push({
          dirPath: directoryPath,
          readdirMs,
          entryCount: dirents.length,
        });
      }

      const baseSegments = path
        .relative(baseRootDir, directoryPath)
        .split(path.sep)
        .filter(Boolean)
        .filter((seg) => !isRouteGroupSegment(seg));

      const nextTasks: TaskExecutor[] = [];
      for (const dirent of dirents) {
        const fileName = dirent.name;
        const matchingExcludePattern = shouldExcludeFile(fileName, excludePatterns);
        if (matchingExcludePattern) {
          fastify.log[logLevel](
            `Ignoring ${fileName} as it matches the exclude pattern ${matchingExcludePattern.source}`,
          );
          continue;
        }

        const fullPath = path.join(directoryPath, fileName);
        if (dirent.isDirectory()) {
          nextTasks.push(createDirectoryScanTask(fullPath));
          continue;
        }
        nextTasks.push(createRouteRegistrationTask(fullPath, fileName, baseSegments));
      }

      return nextTasks;
    };
  };

  const createRouteRegistrationTask = (fullPath: string, fileName: string, baseSegments: string[]): TaskExecutor => {
    return async () => {
      const routeStart = performance.now();

      // Parse filename
      const parsed = parseFileName(fileName, extensions, fullPath);
      if (!parsed) {
        fastify.log[logLevel](
          `Ignoring file ${fullPath} as its extension, .${fileName.split('.').pop()}, isn't in the list of extensions.`,
        );
        return [];
      }

      const { routeSegments, method } = parsed;
      const typedMethod = toHttpMethod(method, fullPath);

      // Convert route segments to route path
      const routePaths = toRoutePaths([...baseSegments, ...routeSegments], convention, fullPath);
      const routePath = routePaths[0]!;

      // Import and register the route
      const importStart = performance.now();
      // Keep ordinary imports available to TypeScript loaders and test transforms.
      // Reserved URL characters require the native file-URL loader.
      const handlerModule = /[?#%]/.test(fullPath)
        ? await loadRouteModule(fullPath)
        : ((await import(fullPath)) as RouteModule);
      const importMs = performance.now() - importStart;
      const url = buildUrl(routePath, mount);

      // Check if this is a defineRoute pattern (route export)
      let handler: RouteHandler;
      let schema: RouteSchema | undefined;

      if (handlerModule.route) {
        // New pattern: route defined using defineRoute()
        if (typeof handlerModule.route.handler !== 'function') {
          throw new Error(`Route handler in file ${fullPath} is not a function`);
        }
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- route modules are untrusted; schema may be absent
        if (handlerModule.route.schema && typeof handlerModule.route.schema !== 'object') {
          throw new Error(`Route schema in file ${fullPath} is not an object`);
        }
        handler = handlerModule.route.handler as RouteHandler;
        schema = handlerModule.route.schema;
      } else {
        // Legacy pattern: default export + optional schema export
        if (typeof handlerModule.default !== 'function') {
          throw new Error(`Default export in file ${fullPath} is not a function`);
        }
        if (handlerModule.schema && typeof handlerModule.schema !== 'object') {
          throw new Error(`Schema export in file ${fullPath} is not an object`);
        }
        handler = handlerModule.default;
        schema = handlerModule.schema;
      }

      const prepareStart = performance.now();

      // Check if this is a mixed schema route (has __zodSchemas or __schemaTypes property)
      const zodSchemas =
        schema && '__zodSchemas' in schema ? (schema as { __zodSchemas: unknown }).__zodSchemas : undefined;
      const schemaTypes =
        schema && '__schemaTypes' in schema ? (schema as { __schemaTypes: unknown }).__schemaTypes : undefined;

      // Validate that param schema properties match route path parameters
      if (schema?.params) {
        const paramsSchemaType =
          schemaTypes && typeof schemaTypes === 'object' && 'params' in schemaTypes
            ? (schemaTypes as SchemaTypeIndicators).params
            : undefined;

        // Get the actual params schema (could be Zod or JSON Schema)
        // For Zod schemas, use the original Zod schema from zodSchemas if available
        // Otherwise, use the JSON Schema from schema.params
        let paramsSchema: unknown = schema.params;
        if (paramsSchemaType === 'zod' && zodSchemas && typeof zodSchemas === 'object' && 'params' in zodSchemas) {
          const zodParamsSchema = (zodSchemas as { params?: z.ZodType }).params;
          if (zodParamsSchema) {
            paramsSchema = zodParamsSchema;
          }
        }

        validateParamsSchema(routePath, paramsSchema, paramsSchemaType, fullPath);
      }

      // Check if we have any Zod schemas (if so, we need custom validation)
      const hasZodSchemas = zodSchemas && Object.keys(zodSchemas).length > 0;
      const hasSchemaTypes = schemaTypes && Object.keys(schemaTypes).length > 0;

      // Check if we have Zod response schemas specifically
      const zodResponseSchemas =
        zodSchemas && typeof zodSchemas === 'object' && 'response' in zodSchemas
          ? (zodSchemas as { response?: Partial<Record<string | number, z.ZodType>> }).response
          : undefined;
      const hasZodResponseSchemas =
        zodResponseValidation && zodResponseSchemas && Object.keys(zodResponseSchemas).length > 0;

      // If we have schema types defined, we need to validate in preValidation for consistent error handling
      const needsCustomValidation = hasZodSchemas || hasSchemaTypes;

      // Always pass schema to Fastify for Swagger/OpenAPI documentation generation.
      // Custom validation happens in preValidation hooks, so passing the schema doesn't interfere.
      // The schema contains JSON Schema (converted from Zod schemas) which Swagger needs for documentation.

      // Create a clean schema object without our internal metadata for Fastify
      // We need to explicitly construct the schema to ensure all properties are present
      const fastifySchema = schema
        ? (() => {
            const cleanSchema: FastifySchema = {};
            if (schema.params) cleanSchema.params = schema.params;
            if (schema.querystring) cleanSchema.querystring = schema.querystring;
            if (schema.body) cleanSchema.body = schema.body;
            if (schema.headers) cleanSchema.headers = schema.headers;
            if (schema.response) cleanSchema.response = schema.response;
            // Copy other properties (description, tags, etc.) but exclude internal metadata
            for (const [key, value] of Object.entries(schema)) {
              if (
                !['params', 'querystring', 'body', 'headers', 'response', '__zodSchemas', '__schemaTypes'].includes(key)
              ) {
                (cleanSchema as Record<string, unknown>)[key] = value;
              }
            }
            return cleanSchema;
          })()
        : undefined;

      // Set up route options - if we have custom validation, disable Fastify's validators
      // BEFORE setting the schema, so Fastify uses our no-op validators
      const routeOptions: Parameters<typeof fastify.route>[0] = {
        method: typedMethod,
        url,
        schema: fastifySchema, // Always pass schema for Swagger/OpenAPI documentation
        handler,
        // Set validatorCompiler and serializerCompiler BEFORE adding preValidation hook
        // to ensure Fastify uses our no-op validators instead of default ones
        ...(needsCustomValidation
          ? {
              // Disable Fastify's validator when we have custom request validation to avoid
              // double validation and conflicts between Zod validation and JSON Schema validation.
              // Swagger will still process the schema for documentation even with no-op validators.
              // The validatorCompiler signature: ({ schema, method, url, httpPart }) => (data) => result
              // Returns a function that always returns true (validation passes)
              // Match the exact signature from Fastify tests to ensure compatibility
              validatorCompiler:
                // biome-ignore lint/correctness/noUnusedFunctionParameters lint/nursery/noShadow: Parameters must match Fastify's signature
                ({ schema: _schema, method: _method, url: _url, httpPart: _httpPart }) => {
                  return () => true; // Always pass validation - we handle it in preValidation hook
                },
              // Only disable serializerCompiler if we have Zod response schemas and validation is enabled
              // Otherwise, let Fastify handle JSON Schema response validation
              ...(hasZodResponseSchemas
                ? {
                    // Disable serialization validation for Zod response schemas - we handle it in preSerialization hook
                    // We use JSON.stringify to bypass fast-json-stringify's schema filtering
                    serializerCompiler:
                      // biome-ignore lint/correctness/noUnusedFunctionParameters lint/nursery/noShadow: Parameters must match Fastify's signature
                      ({
                        schema: _schema,
                        method: _method,
                        url: _url,
                        httpStatus: _httpStatus,
                        contentType: _contentType,
                      }) =>
                        (data) =>
                          JSON.stringify(data),
                  }
                : {}),
            }
          : {}),
      };

      // Add preValidation hook for routes with Zod schemas or mixed schemas
      if (needsCustomValidation) {
        const ajvInstance = await context.getAjv();
        const types = (schemaTypes || {}) as SchemaTypeIndicators;

        const jsonValidators: {
          params?: ((value: unknown) => boolean) & { errors?: JsonSchemaErrorEntry[] | null };
          querystring?: ((value: unknown) => boolean) & { errors?: JsonSchemaErrorEntry[] | null };
          body?: ((value: unknown) => boolean) & { errors?: JsonSchemaErrorEntry[] | null };
          headers?: ((value: unknown) => boolean) & { errors?: JsonSchemaErrorEntry[] | null };
        } = {};

        if (ajvInstance) {
          if (types.params === 'json' && schema?.params) {
            jsonValidators.params = ajvInstance.compile(schema.params) as typeof jsonValidators.params;
          }
          if (types.querystring === 'json' && schema?.querystring) {
            jsonValidators.querystring = ajvInstance.compile(schema.querystring) as typeof jsonValidators.querystring;
          }
          if (types.body === 'json' && schema?.body) {
            jsonValidators.body = ajvInstance.compile(schema.body) as typeof jsonValidators.body;
          }
          if (types.headers === 'json' && schema?.headers) {
            jsonValidators.headers = ajvInstance.compile(schema.headers) as typeof jsonValidators.headers;
          }
        }

        routeOptions.preValidation = async (request, reply) => {
          const zodSchema = (zodSchemas || {}) as {
            params?: z.ZodType;
            querystring?: z.ZodType;
            body?: z.ZodType;
            headers?: z.ZodType;
          };

          // Validate params
          if (types.params === 'zod' && zodSchema.params) {
            const paramsResult = zodSchema.params.safeParse(request.params);
            if (!paramsResult.success) {
              return reply.status(400).send({
                error: formatZodError(paramsResult.error, 'params'),
              });
            }
            // Replace request.params with validated data
            (request as { params: unknown }).params = paramsResult.data;
          } else if (types.params === 'json' && jsonValidators.params) {
            if (!jsonValidators.params(request.params)) {
              return reply.status(400).send({
                error: formatJsonSchemaError(jsonValidators.params.errors ?? [], 'params'),
              });
            }
          }

          // Validate querystring (Fastify uses request.query, not request.querystring)
          if (types.querystring === 'zod' && zodSchema.querystring) {
            const querystringResult = zodSchema.querystring.safeParse(request.query);
            if (!querystringResult.success) {
              return reply.status(400).send({
                error: formatZodError(querystringResult.error, 'querystring'),
              });
            }
            // Replace request.query with validated data
            (request as { query: unknown }).query = querystringResult.data;
          } else if (types.querystring === 'json' && jsonValidators.querystring) {
            // Coerce querystring values (HTTP querystring params are always strings)
            // Convert 'true'/'false' strings to booleans, numbers to numbers, etc.
            const queryObj = request.query as Record<string, unknown> | null | undefined;
            const coercedQuery: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(queryObj ?? {})) {
              if (typeof value === 'string') {
                // Try to coerce boolean strings
                if (value === 'true') {
                  coercedQuery[key] = true;
                } else if (value === 'false') {
                  coercedQuery[key] = false;
                } else {
                  // Try to coerce to number
                  const numValue = Number(value);
                  if (!Number.isNaN(numValue) && value.trim() !== '' && !value.includes('.')) {
                    coercedQuery[key] = numValue;
                  } else {
                    coercedQuery[key] = value;
                  }
                }
              } else {
                coercedQuery[key] = value;
              }
            }
            // Validate the coerced query object
            if (!jsonValidators.querystring(coercedQuery)) {
              return reply.status(400).send({
                error: formatJsonSchemaError(jsonValidators.querystring.errors ?? [], 'querystring'),
              });
            }
            // Update request.query with coerced values (Ajv may have further modified them)
            (request as { query: unknown }).query = coercedQuery;
          }

          // Validate body
          if (types.body === 'zod' && zodSchema.body) {
            const bodyResult = zodSchema.body.safeParse(request.body);
            if (!bodyResult.success) {
              return reply.status(400).send({
                error: formatZodError(bodyResult.error, 'body'),
              });
            }
            // Replace request.body with validated data
            (request as { body: unknown }).body = bodyResult.data;
          } else if (types.body === 'json' && jsonValidators.body) {
            if (!jsonValidators.body(request.body)) {
              return reply.status(400).send({
                error: formatJsonSchemaError(jsonValidators.body.errors ?? [], 'body'),
              });
            }
          }

          // Validate headers
          if (types.headers === 'zod' && zodSchema.headers) {
            const headersResult = zodSchema.headers.safeParse(request.headers);
            if (!headersResult.success) {
              return reply.status(400).send({
                error: formatZodError(headersResult.error, 'headers'),
              });
            }
            // Replace request.headers with validated data
            (request as { headers: unknown }).headers = headersResult.data;
          } else if (types.headers === 'json' && jsonValidators.headers) {
            if (!jsonValidators.headers(request.headers)) {
              return reply.status(400).send({
                error: formatJsonSchemaError(jsonValidators.headers.errors ?? [], 'headers'),
              });
            }
          }
        };
      }

      // Add preSerialization hook for Zod response schemas when validation is enabled
      if (hasZodResponseSchemas) {
        const zodValidationHook = async (
          // biome-ignore lint/correctness/noUnusedFunctionParameters: Parameters must match Fastify's signature
          _request: FastifyRequest,
          reply: FastifyReply,
          payload: unknown,
        ) => {
          const statusCode = reply.statusCode;
          const zodResponseSchema = zodResponseSchemas[statusCode];

          // If we have a Zod schema for this status code, validate the payload
          if (zodResponseSchema) {
            const result = zodResponseSchema.safeParse(payload);
            if (!result.success) {
              // Response validation failure is a server error (500)
              // We need to change the status code and payload before serialization
              fastify.log.error(
                {
                  statusCode,
                  validationError: result.error,
                  payload,
                },
                'Response validation failed',
              );
              // Set status code and replace payload with error
              reply.code(500);
              return {
                error: 'Internal Server Error',
                message: 'Response validation failed',
                details: formatZodError(result.error, 'response'),
              };
            }
            // Return validated data (Zod may have transformed it)
            return result.data;
          }

          // No Zod schema for this status code, return payload as-is
          // (JSON Schema validation will be handled by Fastify's serializerCompiler if enabled)
          return payload;
        };

        // Handle case where preSerialization might already be set (e.g., by @fastify/response-validation)
        // Always use array format to be compatible with plugins that expect arrays
        // Note: @fastify/response-validation registers hooks via onRoute, which runs after route registration
        // So we set up our hook here, and it will be merged with plugin hooks
        if (Array.isArray(routeOptions.preSerialization)) {
          // Append our hook (plugin hooks will be added via onRoute)
          routeOptions.preSerialization.push(zodValidationHook);
        } else if (routeOptions.preSerialization) {
          // If it's already a function, convert to array
          routeOptions.preSerialization = [routeOptions.preSerialization, zodValidationHook];
        } else {
          // Set as array to be compatible with @fastify/response-validation plugin
          routeOptions.preSerialization = [zodValidationHook];
        }
      }

      const prepareMs = performance.now() - prepareStart;
      for (const [index, concretePath] of routePaths.entries()) {
        const concreteUrl = buildUrl(concretePath, mount);
        const concreteSchema = fastifySchema ? { ...fastifySchema } : undefined;
        if (
          index > 0 &&
          concreteSchema &&
          'operationId' in concreteSchema &&
          typeof concreteSchema.operationId === 'string'
        ) {
          concreteSchema.operationId = `${concreteSchema.operationId}-optional-${index}`;
        }
        // Keep documentation schemas aligned with the concrete path. Optional properties
        // absent from this variant do not participate in validation or documentation.
        if (
          routePaths.length > 1 &&
          !concretePath.includes('*') &&
          concreteSchema?.params &&
          typeof concreteSchema.params === 'object'
        ) {
          const params = concreteSchema.params as { properties?: Record<string, unknown>; required?: string[] };
          if (params.properties) {
            const names = extractRouteParams(concretePath);
            concreteSchema.params = {
              ...params,
              properties: Object.fromEntries(
                Object.entries(params.properties).filter(([name]) => names.includes(name)),
              ),
            };
          }
        }
        if (logRoutes) {
          fastify.log[logLevel](
            `Registering route ${typedMethod.toUpperCase()} ${concreteUrl} ${schema ? '(with schema)' : ''} from ${fullPath}`,
          );
        }
        const registerStart = performance.now();
        fastify.route({ ...routeOptions, url: concreteUrl, schema: concreteSchema });
        const registerMs = performance.now() - registerStart;
        if (context.profiling.enabled) {
          context.profiling.routes.push({
            filePath: fullPath,
            method: typedMethod,
            url: concreteUrl,
            importMs,
            prepareMs,
            registerMs,
            totalMs: performance.now() - routeStart,
          });
        }
      }

      return [];
    };
  };

  await executeTaskQueue([createDirectoryScanTask(dir)], context.taskLimit);
}

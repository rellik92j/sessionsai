import { EventEmitter } from 'node:events';

interface DiffLine {
	op: "add" | "remove";
	text: string;
}
interface TextDiff {
	added: number;
	removed: number;
	/** Changed lines only, in file order. No context lines. */
	lines: DiffLine[];
	/** Too large to diff; counts are line totals, `lines` is empty. The text is in `before` and `after`. */
	truncated?: boolean;
	/**
	 * With `truncated` only: the two texts, without the lines at the start and
	 * the end that they share. Every line in between, changed or not.
	 */
	before?: string;
	after?: string;
}
interface FieldChange {
	/** Dotted path into the frontmatter: "dueDate", "sync.state", "labels". */
	field: string;
	/** Rendered value. Absent means the field was not present on that side. */
	before?: string;
	after?: string;
	/**
	 * Which entries came and went. Present for array fields with a change, also
	 * where a side is absent: the first entry of a list, or the last one gone.
	 */
	items?: EntryChange[];
}
interface EntryChange {
	op: "added" | "removed" | "changed";
	before?: string;
	after?: string;
}
type FileChangeKind = "added" | "modified" | "deleted" | "trashed" | "restored" | "renamed";
interface FileChange {
	kind: FileChangeKind;
	/** POSIX, vault-relative. */
	path: string;
	/** The other end of a rename/trash/restore. */
	fromPath?: string;
	subject: "item" | "project" | "scratch" | "other";
	/** OPS-5, OPS for a project, the note's id for a scratch note. */
	key?: string;
	/** summary / name / a note's first line, newer side preferred. */
	title?: string;
	fields: FieldChange[];
	bodyChanged: boolean;
	/** The line-level diff, present whenever `bodyChanged` came from two parsed sides. */
	body?: TextDiff;
	/** Why `fields` is empty despite a change. */
	unparsed?: "binary" | "partial" | "unparsable";
}
interface HistoryEntry {
	/** Full hash, %H. */
	hash: string;
	shortHash: string;
	author: string;
	/** %cI — the same shape as `gitStatus().lastCommit.at`. */
	at: string;
	subject: string;
	files: FileChange[];
}
interface HistoryPage {
	entries: HistoryEntry[];
	/** git had more past `limit`. Drives "Load more". */
	hasMore: boolean;
	/**
	 * Why there is no history to read, on an empty page only: git is not
	 * installed, the vault is not in a repository, or nothing is committed yet.
	 * An empty page without it means git answered and nothing matched. A read
	 * that failed is neither: `Vault.history()` rejects.
	 */
	noHistory?: "no-git" | "not-a-repo" | "no-commits";
}
type Schema = ObjectSchema | ArraySchema | StringSchema | NumberSchema | IntegerSchema | BooleanSchema | NullSchema;
type _JSONSchema = boolean | JSONSchema;
type SchemaType = "object" | "array" | "string" | "number" | "boolean" | "null" | "integer";
type JSONSchema = {
	[k: string]: unknown;
	$schema?: "https://json-schema.org/draft/2020-12/schema" | "http://json-schema.org/draft-07/schema#" | "http://json-schema.org/draft-04/schema#";
	$id?: string;
	$anchor?: string;
	$ref?: string;
	$dynamicRef?: string;
	$dynamicAnchor?: string;
	$vocabulary?: Record<string, boolean>;
	$comment?: string;
	$defs?: Record<string, JSONSchema>;
	type?: SchemaType | SchemaType[];
	additionalItems?: _JSONSchema;
	unevaluatedItems?: _JSONSchema;
	prefixItems?: _JSONSchema[];
	items?: _JSONSchema | _JSONSchema[];
	contains?: _JSONSchema;
	additionalProperties?: _JSONSchema;
	unevaluatedProperties?: _JSONSchema;
	properties?: Record<string, _JSONSchema>;
	patternProperties?: Record<string, _JSONSchema>;
	dependentSchemas?: Record<string, _JSONSchema>;
	propertyNames?: _JSONSchema;
	if?: _JSONSchema;
	then?: _JSONSchema;
	else?: _JSONSchema;
	allOf?: JSONSchema[];
	anyOf?: JSONSchema[];
	oneOf?: JSONSchema[];
	not?: _JSONSchema;
	multipleOf?: number;
	maximum?: number;
	exclusiveMaximum?: number | boolean;
	minimum?: number;
	exclusiveMinimum?: number | boolean;
	maxLength?: number;
	minLength?: number;
	pattern?: string;
	maxItems?: number;
	minItems?: number;
	uniqueItems?: boolean;
	maxContains?: number;
	minContains?: number;
	maxProperties?: number;
	minProperties?: number;
	required?: string[];
	dependentRequired?: Record<string, string[]>;
	enum?: Array<string | number | boolean | null>;
	const?: string | number | boolean | null;
	id?: string;
	title?: string;
	description?: string;
	default?: unknown;
	deprecated?: boolean;
	readOnly?: boolean;
	writeOnly?: boolean;
	nullable?: boolean;
	examples?: unknown[];
	format?: string;
	contentMediaType?: string;
	contentEncoding?: string;
	contentSchema?: JSONSchema;
	_prefault?: unknown;
};
type BaseSchema = JSONSchema;
interface ObjectSchema extends JSONSchema {
	type: "object";
}
interface ArraySchema extends JSONSchema {
	type: "array";
}
interface StringSchema extends JSONSchema {
	type: "string";
}
interface NumberSchema extends JSONSchema {
	type: "number";
}
interface IntegerSchema extends JSONSchema {
	type: "integer";
}
interface BooleanSchema extends JSONSchema {
	type: "boolean";
}
interface NullSchema extends JSONSchema {
	type: "null";
}
interface StandardTypedV1<Input = unknown, Output = Input> {
	/** The Standard properties. */
	readonly "~standard": StandardTypedV1.Props<Input, Output>;
}
declare namespace StandardTypedV1 {
	/** The Standard properties interface. */
	interface Props<Input = unknown, Output = Input> {
		/** The version number of the standard. */
		readonly version: 1;
		/** The vendor name of the schema library. */
		readonly vendor: string;
		/** Inferred types associated with the schema. */
		readonly types?: Types<Input, Output> | undefined;
	}
	/** The Standard types interface. */
	interface Types<Input = unknown, Output = Input> {
		/** The input type of the schema. */
		readonly input: Input;
		/** The output type of the schema. */
		readonly output: Output;
	}
	/** Infers the input type of a Standard. */
	type InferInput<Schema extends StandardTypedV1> = NonNullable<Schema["~standard"]["types"]>["input"];
	/** Infers the output type of a Standard. */
	type InferOutput<Schema extends StandardTypedV1> = NonNullable<Schema["~standard"]["types"]>["output"];
}
interface StandardSchemaV1<Input = unknown, Output = Input> {
	/** The Standard Schema properties. */
	readonly "~standard": StandardSchemaV1.Props<Input, Output>;
}
declare namespace StandardSchemaV1 {
	/** The Standard Schema properties interface. */
	interface Props<Input = unknown, Output = Input> extends StandardTypedV1.Props<Input, Output> {
		/** Validates unknown input values. */
		readonly validate: (value: unknown, options?: StandardSchemaV1.Options | undefined) => Result<Output> | Promise<Result<Output>>;
	}
	/** The result interface of the validate function. */
	type Result<Output> = SuccessResult<Output> | FailureResult;
	/** The result interface if validation succeeds. */
	interface SuccessResult<Output> {
		/** The typed output value. */
		readonly value: Output;
		/** The absence of issues indicates success. */
		readonly issues?: undefined;
	}
	interface Options {
		/** Implicit support for additional vendor-specific parameters, if needed. */
		readonly libraryOptions?: Record<string, unknown> | undefined;
	}
	/** The result interface if validation fails. */
	interface FailureResult {
		/** The issues of failed validation. */
		readonly issues: ReadonlyArray<Issue>;
	}
	/** The issue interface of the failure output. */
	interface Issue {
		/** The error message of the issue. */
		readonly message: string;
		/** The path of the issue, if any. */
		readonly path?: ReadonlyArray<PropertyKey | PathSegment> | undefined;
	}
	/** The path segment interface of the issue. */
	interface PathSegment {
		/** The key representing a path segment. */
		readonly key: PropertyKey;
	}
	/** The Standard types interface. */
	interface Types<Input = unknown, Output = Input> extends StandardTypedV1.Types<Input, Output> {
	}
	/** Infers the input type of a Standard. */
	type InferInput<Schema extends StandardTypedV1> = StandardTypedV1.InferInput<Schema>;
	/** Infers the output type of a Standard. */
	type InferOutput<Schema extends StandardTypedV1> = StandardTypedV1.InferOutput<Schema>;
}
interface StandardJSONSchemaV1<Input = unknown, Output = Input> {
	/** The Standard JSON Schema properties. */
	readonly "~standard": StandardJSONSchemaV1.Props<Input, Output>;
}
declare namespace StandardJSONSchemaV1 {
	/** The Standard JSON Schema properties interface. */
	interface Props<Input = unknown, Output = Input> extends StandardTypedV1.Props<Input, Output> {
		/** Methods for generating the input/output JSON Schema. */
		readonly jsonSchema: Converter;
	}
	/** The Standard JSON Schema converter interface. */
	interface Converter {
		/** Converts the input type to JSON Schema. May throw if conversion is not supported. */
		readonly input: (options: StandardJSONSchemaV1.Options) => Record<string, unknown>;
		/** Converts the output type to JSON Schema. May throw if conversion is not supported. */
		readonly output: (options: StandardJSONSchemaV1.Options) => Record<string, unknown>;
	}
	/** The target version of the generated JSON Schema.
	 *
	 * It is *strongly recommended* that implementers support `"draft-2020-12"` and `"draft-07"`, as they are both in wide use.
	 *
	 * The `"openapi-3.0"` target is intended as a standardized specifier for OpenAPI 3.0 which is a superset of JSON Schema `"draft-04"`.
	 *
	 * All other targets can be implemented on a best-effort basis. Libraries should throw if they don't support a specified target.
	 */
	type Target = "draft-2020-12" | "draft-07" | "openapi-3.0" | ({} & string);
	/** The options for the input/output methods. */
	interface Options {
		/** Specifies the target version of the generated JSON Schema. Support for all versions is on a best-effort basis. If a given version is not supported, the library should throw. */
		readonly target: Target;
		/** Implicit support for additional vendor-specific parameters, if needed. */
		readonly libraryOptions?: Record<string, unknown> | undefined;
	}
	/** The Standard types interface. */
	interface Types<Input = unknown, Output = Input> extends StandardTypedV1.Types<Input, Output> {
	}
	/** Infers the input type of a Standard. */
	type InferInput<Schema extends StandardTypedV1> = StandardTypedV1.InferInput<Schema>;
	/** Infers the output type of a Standard. */
	type InferOutput<Schema extends StandardTypedV1> = StandardTypedV1.InferOutput<Schema>;
}
interface StandardSchemaWithJSONProps<Input = unknown, Output = Input> extends StandardSchemaV1.Props<Input, Output>, StandardJSONSchemaV1.Props<Input, Output> {
}
declare const $output: unique symbol;
type $output = typeof $output;
declare const $input: unique symbol;
type $input = typeof $input;
type $replace<Meta, S extends $ZodType> = Meta extends $output ? output<S> : Meta extends $input ? input<S> : Meta extends (infer M)[] ? $replace<M, S>[] : Meta extends (...args: infer P) => infer R ? (...args: {
	[K in keyof P]: $replace<P[K], S>;
}) => $replace<R, S> : Meta extends object ? {
	[K in keyof Meta]: $replace<Meta[K], S>;
} : Meta;
type MetadataType = object | undefined;
declare class $ZodRegistry<Meta extends MetadataType = MetadataType, Schema extends $ZodType = $ZodType> {
	_meta: Meta;
	_schema: Schema;
	_map: WeakMap<Schema, $replace<Meta, Schema>>;
	_idmap: Map<string, Schema>;
	add<S extends Schema>(schema: S, ..._meta: undefined extends Meta ? [
		$replace<Meta, S>?
	] : [
		$replace<Meta, S>
	]): this;
	clear(): this;
	remove(schema: Schema): this;
	get<S extends Schema>(schema: S): $replace<Meta, S> | undefined;
	has(schema: Schema): boolean;
}
interface JSONSchemaMeta {
	id?: string | undefined;
	title?: string | undefined;
	description?: string | undefined;
	deprecated?: boolean | undefined;
	[k: string]: unknown;
}
interface GlobalMeta extends JSONSchemaMeta {
}
declare function registry<T extends MetadataType = MetadataType, S extends $ZodType = $ZodType>(): $ZodRegistry<T, S>;
declare const globalRegistry: $ZodRegistry<GlobalMeta>;
type Processor<T extends schemas.$ZodType = schemas.$ZodType> = (schema: T, ctx: ToJSONSchemaContext, json: JSONSchema$1.BaseSchema, params: ProcessParams) => void;
/**
 * Called for each schema that has no JSON Schema equivalent. Return a JSON Schema to use in its
 * place, `"any"` to fall back to the `unrepresentable: "any"` behavior, or `"throw"`/`undefined` to
 * throw the default error. Throwing from the handler propagates, so custom errors work too.
 */
type UnrepresentableHandler<T extends schemas.$ZodType = schemas.$ZodType> = (ctx: {
	zodSchema: T;
	path: (string | number)[];
	/** The error Zod would throw. Distinguishes sites that share a `zodSchema`, e.g. an `undefined`
	 *  vs a `bigint` member of the same literal. */
	message: string;
}) => JSONSchema$1.BaseSchema | "throw" | "any" | undefined;
interface JSONSchemaGeneratorParams {
	processors: Record<string, Processor>;
	/** A registry used to look up metadata for each schema. Any schema with an `id` property will be extracted as a $def.
	 *  @default globalRegistry */
	metadata?: $ZodRegistry<Record<string, any>>;
	/** The JSON Schema version to target.
	 * - `"draft-2020-12"` — Default. JSON Schema Draft 2020-12
	 * - `"draft-07"` — JSON Schema Draft 7
	 * - `"draft-04"` — JSON Schema Draft 4
	 * - `"openapi-3.0"` — OpenAPI 3.0 Schema Object */
	target?: "draft-04" | "draft-07" | "draft-2020-12" | "openapi-3.0" | ({} & string) | undefined;
	/** How to handle unrepresentable types.
	 * - `"throw"` — Default. Unrepresentable types throw an error
	 * - `"any"` — Unrepresentable types become `{}`
	 * - A function — called once per unrepresentable schema; see {@link UnrepresentableHandler}. */
	unrepresentable?: "throw" | "any" | UnrepresentableHandler<schemas.$ZodTypes>;
	/** Arbitrary custom logic that can be used to modify the generated JSON Schema. */
	override?: (ctx: {
		zodSchema: schemas.$ZodTypes;
		jsonSchema: JSONSchema$1.BaseSchema;
		path: (string | number)[];
	}) => void;
	/** Whether to extract the `"input"` or `"output"` type. Relevant to transforms, defaults, coerced primitives, etc.
	 * - `"output"` — Default. Convert the output schema.
	 * - `"input"` — Convert the input schema. */
	io?: "input" | "output";
	cycles?: "ref" | "throw";
	reused?: "ref" | "inline";
	external?: {
		registry: $ZodRegistry<{
			id?: string | undefined;
		}>;
		uri?: ((id: string) => string) | undefined;
		defs: Record<string, JSONSchema$1.BaseSchema>;
	} | undefined;
}
/**
 * Parameters for the toJSONSchema function.
 */
type ToJSONSchemaParams = Omit<JSONSchemaGeneratorParams, "processors" | "external">;
/**
 * Parameters for the toJSONSchema function when passing a registry.
 */
interface RegistryToJSONSchemaParams extends ToJSONSchemaParams {
	uri?: (id: string) => string;
}
interface ProcessParams {
	schemaPath: schemas.$ZodType[];
	path: (string | number)[];
}
interface Seen {
	/** JSON Schema result for this Zod schema */
	schema: JSONSchema$1.BaseSchema;
	/** A cached version of the schema that doesn't get overwritten during ref resolution */
	def?: JSONSchema$1.BaseSchema;
	defId?: string | undefined;
	/** Number of times this schema was encountered during traversal */
	count: number;
	/** Cycle path */
	cycle?: (string | number)[] | undefined;
	isParent?: boolean | undefined;
	/** Schema to inherit JSON Schema properties from (set by processor for wrappers) */
	ref?: schemas.$ZodType | null;
	/** JSON Schema property path for this schema */
	path?: (string | number)[] | undefined;
}
interface ToJSONSchemaContext {
	processors: Record<string, Processor>;
	metadataRegistry: $ZodRegistry<Record<string, any>>;
	target: "draft-04" | "draft-07" | "draft-2020-12" | "openapi-3.0" | ({} & string);
	unrepresentable: "throw" | "any" | UnrepresentableHandler;
	override: (ctx: {
		zodSchema: schemas.$ZodType;
		jsonSchema: JSONSchema$1.BaseSchema;
		path: (string | number)[];
	}) => void;
	io: "input" | "output";
	counter: number;
	seen: Map<schemas.$ZodType, Seen>;
	/** Registry conversions share one `seen` map across every emitted schema. These hold the
	 * `external` the whole-map passes below last ran for, so the passes are not repeated once per
	 * schema — and still re-run if the map grows or `external` is swapped. `sharedEmitDoneFor`
	 * covers both passes in `finalize`: the ref flattening and the `$defs` build.
	 *
	 * The passes are valid only while nothing they read has changed, so both are cleared in
	 * `processSchema()` when the map grows, and in `JSONSchemaGenerator.emit()`, which can also change
	 * the `cycles` and `reused` they branch on.
	 *
	 * One case is deliberately not covered: an `override` callback that writes to
	 * `metadataRegistry` mid-conversion. It runs inside `finalize`, so a registry conversion has
	 * nowhere left to clear the guards, and later schemas keep the ids the first pass saw. That
	 * output was never coherent — before this, whether a shared subschema was inlined or extracted
	 * depended on which registry entry happened to be emitted when the callback fired. */
	sharedDefsExtractedFor?: ToJSONSchemaContext["external"];
	sharedEmitDoneFor?: ToJSONSchemaContext["external"];
	cycles: "ref" | "throw";
	reused: "ref" | "inline";
	/** The `allOf` array of each intersection encountered during traversal, innermost first. `finalize` folds every emitted object holding one; see `foldIntersection`. */
	intersections: JSONSchema$1.BaseSchema[][];
	/** Rewrites a processor deferred to `finalize`, where the flatten has resolved every ref and the union branches are in place. */
	deferred: (() => void)[];
	external?: {
		registry: $ZodRegistry<{
			id?: string | undefined;
		}>;
		uri?: ((id: string) => string) | undefined;
		defs: Record<string, JSONSchema$1.BaseSchema>;
	} | undefined;
}
declare function initializeContext(params: JSONSchemaGeneratorParams): ToJSONSchemaContext;
/**
 * Applies the `unrepresentable` setting at a site that has no JSON Schema equivalent. Throws
 * `message` unless the setting (or the handler's return value) says otherwise. Returns `true` if a
 * custom JSON Schema was written into `json`, in which case the caller must not write its own.
 */
declare function handleUnrepresentable(schema: schemas.$ZodType, ctx: ToJSONSchemaContext, json: JSONSchema$1.BaseSchema, params: ProcessParams, message: string): boolean;
declare function processSchema<T extends schemas.$ZodType>(schema: T, ctx: ToJSONSchemaContext, _params?: ProcessParams): JSONSchema$1.BaseSchema;
declare function extractDefs<T extends schemas.$ZodType>(ctx: ToJSONSchemaContext, schema: T): void;
declare function finalize<T extends schemas.$ZodType>(ctx: ToJSONSchemaContext, schema: T): ZodStandardJSONSchemaPayload<T>;
type ZodStandardSchemaWithJSON<T> = StandardSchemaWithJSONProps<core.input<T>, core.output<T>>;
interface ZodStandardJSONSchemaPayload<T> extends JSONSchema$1.BaseSchema {
	"~standard": ZodStandardSchemaWithJSON<T>;
}
/**
 * Creates a toJSONSchema method for a schema instance.
 * This encapsulates the logic of initializing context, processing, extracting defs, and finalizing.
 */
declare const createToJSONSchemaMethod: <T extends schemas.$ZodType>(schema: T, processors?: Record<string, Processor>) => (params?: ToJSONSchemaParams) => ZodStandardJSONSchemaPayload<T>;
type StandardJSONSchemaMethodParams = Parameters<StandardJSONSchemaV1["~standard"]["jsonSchema"]["input"]>[0];
declare const createStandardJSONSchemaMethod: <T extends schemas.$ZodType>(schema: T, io: "input" | "output", processors?: Record<string, Processor>) => (params?: StandardJSONSchemaMethodParams) => JSONSchema$1.BaseSchema;
type JSONType = string | number | boolean | null | JSONType[] | {
	[key: string]: JSONType;
};
type JWTAlgorithm = "HS256" | "HS384" | "HS512" | "RS256" | "RS384" | "RS512" | "ES256" | "ES384" | "ES512" | "PS256" | "PS384" | "PS512" | "EdDSA" | (string & {});
type HashAlgorithm = "md5" | "sha1" | "sha256" | "sha384" | "sha512";
type HashEncoding = "hex" | "base64" | "base64url";
type HashFormat = `${HashAlgorithm}_${HashEncoding}`;
type IPVersion = "v4" | "v6";
type MimeTypes = "application/json" | "application/xml" | "application/x-www-form-urlencoded" | "application/javascript" | "application/pdf" | "application/zip" | "application/vnd.ms-excel" | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" | "application/msword" | "application/vnd.openxmlformats-officedocument.wordprocessingml.document" | "application/vnd.ms-powerpoint" | "application/vnd.openxmlformats-officedocument.presentationml.presentation" | "application/octet-stream" | "application/graphql" | "text/html" | "text/plain" | "text/css" | "text/javascript" | "text/csv" | "image/png" | "image/jpeg" | "image/gif" | "image/svg+xml" | "image/webp" | "audio/mpeg" | "audio/ogg" | "audio/wav" | "audio/webm" | "video/mp4" | "video/webm" | "video/ogg" | "font/woff" | "font/woff2" | "font/ttf" | "font/otf" | "multipart/form-data" | (string & {});
type ParsedTypes = "string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function" | "file" | "date" | "array" | "map" | "set" | "nan" | "null" | "promise";
type AssertEqual<T, U> = (<V>() => V extends T ? 1 : 2) extends <V>() => V extends U ? 1 : 2 ? true : false;
type AssertNotEqual<T, U> = (<V>() => V extends T ? 1 : 2) extends <V>() => V extends U ? 1 : 2 ? false : true;
type AssertExtends<T, U> = T extends U ? T : never;
type ToZodMismatch<T, S extends schemas.$ZodType> = {
	"types do not match": {
		expected: T;
		received: S["_zod"]["output"];
	};
};
type ToZodKeyMismatch<Expected, Received> = schemas.$ZodType & {
	"types do not match": {
		expected: Expected;
		received: Received;
	};
};
declare const toZodDummy: unique symbol;
type ToZodNormalize<T> = [
	T
] extends [
	(...args: any[]) => any
] ? T : [
	T
] extends [
	object
] ? {
	[K in keyof T]: ToZodNormalize<T[K]>;
} : T | typeof toZodDummy;
type ToZodEqual<Output, T> = AssertEqual<Output, T> extends true ? true : IsAny<Output> extends true ? false : IsAny<T> extends true ? false : AssertEqual<ToZodNormalize<Output>, ToZodNormalize<T>>;
type ToZodShape<Shape, T> = {
	[K in keyof Shape]: Shape[K] extends schemas.$ZodType ? K extends keyof T ? ToZodEqual<Shape[K]["_zod"]["output"], T[K]> extends true ? Shape[K] : ToZodKeyMismatch<T[K], Shape[K]["_zod"]["output"]> : ToZodKeyMismatch<never, Shape[K]["_zod"]["output"]> : Shape[K];
} & {
	[K in Exclude<keyof T, keyof Shape>]: ToZodKeyMismatch<T[K], never>;
};
type ToZodExpand<X> = {
	[K in keyof X]: X[K];
} & {};
type ToZodTarget<S extends schemas.$ZodType, T> = S extends schemas.$ZodObject<infer Shape, infer Config> ? T extends object ? AssertEqual<ToZodExpand<ToZodShape<Shape, T>>, ToZodExpand<Shape>> extends true ? S & ToZodMismatch<T, S> : schemas.$ZodObject<ToZodExpand<ToZodShape<Shape, T>>, Config> : S & ToZodMismatch<T, S> : S & ToZodMismatch<T, S>;
type IsAny<T> = 0 extends 1 & T ? true : false;
type Omit$1<T, K extends keyof T> = Pick<T, Exclude<keyof T, K>>;
type OmitKeys<T, K extends string> = Pick<T, Exclude<keyof T, K>>;
type MakePartial<T, K extends keyof T> = Omit$1<T, K> & InexactPartial<Pick<T, K>>;
type MakeRequired<T, K extends keyof T> = Omit$1<T, K> & Required<Pick<T, K>>;
type Exactly<T, X> = T & Record<Exclude<keyof X, keyof T>, never>;
type NoUndefined<T> = T extends undefined ? never : T;
type Whatever = {} | undefined | null;
type Widen<T> = T extends string ? string : T extends number ? number : T extends boolean ? boolean : T extends bigint ? bigint : T;
type LoosePartial<T extends object> = InexactPartial<T> & {
	[k: string]: unknown;
};
type Mask<Keys extends PropertyKey> = {
	[K in Keys]?: true;
};
type Writeable<T> = {
	-readonly [P in keyof T]: T[P];
} & {};
type InexactPartial<T> = {
	[P in keyof T]?: T[P] | undefined;
};
type EmptyObject = Record<string, never>;
type BuiltIn = (((...args: any[]) => any) | (new (...args: any[]) => any)) | {
	readonly [Symbol.toStringTag]: string;
} | Date | Error | Generator | Promise<unknown> | RegExp;
type MakeReadonly<T> = T extends Map<infer K, infer V> ? ReadonlyMap<K, V> : T extends Set<infer V> ? ReadonlySet<V> : T extends [
	infer Head,
	...infer Tail
] ? readonly [
	Head,
	...Tail
] : T extends Array<infer V> ? ReadonlyArray<V> : T extends BuiltIn ? T : Readonly<T>;
type SomeObject = Record<PropertyKey, any>;
type Identity<T> = T;
type Flatten<T> = Identity<{
	[k in keyof T]: T[k];
}>;
type Mapped<T> = {
	[k in keyof T]: T[k];
};
type Prettify<T> = {
	[K in keyof T]: T[K];
} & {};
type NoNeverKeys<T> = {
	[k in keyof T]: [
		T[k]
	] extends [
		never
	] ? never : k;
}[keyof T];
type NoNever<T> = Identity<{
	[k in NoNeverKeys<T>]: k extends keyof T ? T[k] : never;
}>;
type Extend<A extends SomeObject, B extends SomeObject> = Flatten<keyof A & keyof B extends never ? A & B : {
	[K in keyof A as K extends keyof B ? never : K]: A[K];
} & {
	[K in keyof B]: B[K];
}>;
type TupleItems = ReadonlyArray<schemas.SomeType>;
type AnyFunc = (...args: any[]) => any;
type IsProp<T, K extends keyof T> = T[K] extends AnyFunc ? never : K;
type MaybeAsync<T> = T | Promise<T>;
type KeyOf<T> = keyof OmitIndexSignature<T>;
type OmitIndexSignature<T> = {
	[K in keyof T as string extends K ? never : K extends string ? K : never]: T[K];
};
type ExtractIndexSignature<T> = {
	[K in keyof T as string extends K ? K : K extends string ? never : K]: T[K];
};
type Keys<T extends object> = keyof OmitIndexSignature<T>;
type SchemaClass<T extends schemas.SomeType> = {
	new (def: T["_zod"]["def"]): T;
};
type EnumValue = string | number;
type EnumLike = Readonly<Record<string, EnumValue>>;
type ToEnum<T extends EnumValue> = Flatten<{
	[k in T]: k;
}>;
type KeysEnum<T extends object> = ToEnum<Exclude<keyof T, symbol>>;
type KeysArray<T extends object> = Flatten<(keyof T & string)[]>;
type Literal = string | number | bigint | boolean | null | undefined;
type LiteralArray = Array<Literal>;
type Primitive = string | number | symbol | bigint | boolean | null | undefined;
type PrimitiveArray = Array<Primitive>;
type HasSize = {
	size: number;
};
type HasLength = {
	length: number;
};
type Numeric = number | bigint | Date;
type SafeParseResult<T> = SafeParseSuccess<T> | SafeParseError<T>;
type SafeParseSuccess<T> = {
	success: true;
	data: T;
	error?: never;
};
type SafeParseError<T> = {
	success: false;
	data?: never;
	error: $ZodError<T>;
};
type PropValues = Record<string, Set<Primitive>>;
type PrimitiveSet = Set<Primitive>;
declare function assertEqual<A, B>(val: AssertEqual<A, B>): AssertEqual<A, B>;
declare function assertNotEqual<A, B>(val: AssertNotEqual<A, B>): AssertNotEqual<A, B>;
declare function toZod<T>(): <S extends schemas.$ZodType>(schema: ToZodEqual<S["_zod"]["output"], T> extends true ? S : ToZodTarget<S, T>) => S;
declare function assertIs<T>(_arg: T): void;
declare function assertNever(_x: never): never;
declare function assert<T>(_: any): asserts _ is T;
declare function getEnumValues(entries: EnumLike): EnumValue[];
declare function joinValues<T extends Primitive[]>(array: T, separator?: string): string;
declare function jsonStringifyReplacer(_: string, value: any): any;
declare function cached<T>(getter: () => T): {
	value: T;
};
declare function nullish(input: any): boolean;
declare function cleanRegex(source: string): string;
declare function floatSafeRemainder(val: number, step: number): number;
declare function defineLazy<T, K extends keyof T>(object: T, key: K, getter: () => T[K]): void;
declare function objectClone(obj: object): any;
declare function assignProp<T extends object, K extends PropertyKey>(target: T, prop: K, value: K extends keyof T ? T[K] : any): void;
/** A def's `shape` accessor, carrying whichever object it currently answers from. */
interface ShapeGetter {
	(): Record<PropertyKey, any>;
	raw: Record<PropertyKey, any>;
}
/**
 * Whichever object a def's `shape` currently answers from: the one the caller passed until the first read, the frozen copy after it.
 *
 * Its keys and descriptors read without invoking anything, which is what lets a discriminated union check its discriminator, and the cycle walk read a shape, without resolving a getter that references the schema being constructed. A def that answers `shape` from an accessor of its own has none.
 */
declare function rawShape(def: any): Record<PropertyKey, any> | undefined;
declare function mergeDefs(...defs: Record<string, any>[]): any;
declare function cloneDef(schema: schemas.$ZodType): any;
declare function getElementAtPath(obj: any, path: (string | number)[] | null | undefined): any;
declare function promiseAllObject<T extends object>(promisesObj: T): Promise<{
	[k in keyof T]: Awaited<T[k]>;
}>;
declare function randomString(length?: number): string;
declare function esc(str: string): string;
declare function slugify(input: string): string;
declare const captureStackTrace: (targetObject: object, constructorOpt?: Function) => void;
declare function isObject(data: any): data is Record<PropertyKey, unknown>;
declare const allowsEval: {
	value: boolean;
};
declare function isPlainObject(o: any): o is Record<PropertyKey, unknown>;
declare function shallowClone(o: any): any;
declare function numKeys(data: any): number;
declare const getParsedType: (data: any) => ParsedTypes;
declare const propertyKeyTypes: Set<string>;
declare const primitiveTypes: Set<string>;
declare function escapeRegex(str: string): string;
declare function clone<T extends schemas.$ZodType>(inst: T, def?: T["_zod"]["def"], params?: {
	parent: boolean;
}): T;
type EmptyToNever<T> = keyof T extends never ? never : T;
type Normalize<T> = T extends undefined ? never : T extends Record<any, any> ? Flatten<{
	[k in keyof Omit$1<T, "error" | "message">]: T[k];
} & ("error" extends keyof T ? {
	error?: Exclude<T["error"], string>;
} : unknown)> : never;
declare function normalizeParams<T>(_params: T): Normalize<T>;
declare function createTransparentProxy<T extends object>(getter: () => T): T;
declare function stringifyPrimitive(value: any): string;
declare function optionalKeys(shape: schemas.$ZodShape): string[];
type CleanKey<T extends PropertyKey> = T extends `?${infer K}` ? K : T extends `${infer K}?` ? K : T;
type ToCleanMap<T extends schemas.$ZodLooseShape> = {
	[k in keyof T]: k extends `?${infer K}` ? K : k extends `${infer K}?` ? K : k;
};
type FromCleanMap<T extends schemas.$ZodLooseShape> = {
	[k in keyof T as k extends `?${infer K}` ? K : k extends `${infer K}?` ? K : k]: k;
};
declare const NUMBER_FORMAT_RANGES: Record<$ZodNumberFormats, [
	number,
	number
]>;
declare const BIGINT_FORMAT_RANGES: Record<$ZodBigIntFormats, [
	bigint,
	bigint
]>;
declare function pick(schema: schemas.$ZodObject, mask: Record<string, unknown>): any;
declare function omit(schema: schemas.$ZodObject, mask: object): any;
declare function extend(schema: schemas.$ZodObject, shape: schemas.$ZodShape): any;
declare function safeExtend(schema: schemas.$ZodObject, shape: schemas.$ZodShape): any;
declare function merge(a: schemas.$ZodObject, b: schemas.$ZodObject): any;
declare function partial(Class: SchemaClass<schemas.$ZodOptional> | null, schema: schemas.$ZodObject, mask: object | undefined, name?: string): any;
declare function required(Class: SchemaClass<schemas.$ZodNonOptional>, schema: schemas.$ZodObject, mask: object | undefined): any;
type Constructor<T, Def extends any[] = any[]> = new (...args: Def) => T;
declare function aborted(x: schemas.ParsePayload, startIndex?: number): boolean;
declare function explicitlyAborted(x: schemas.ParsePayload, startIndex?: number): boolean;
declare function prefixIssues(path: PropertyKey, issues: $ZodRawIssue[]): $ZodRawIssue[];
declare function unwrapMessage(message: string | {
	message: string;
} | undefined | null): string | undefined;
/** The leading size checks of `defChecks` that set an upper bound, each paired with it. */
declare function sizeCaps(defChecks: $ZodCheck<never>[] | undefined): [
	number,
	$ZodCheck<never>
][];
declare function attachSchema(issues: $ZodRawIssue[], start: number, inst: schemas.$ZodType): void;
declare function finalizeIssue(iss: $ZodRawIssue, ctx: schemas.ParseContextInternal | undefined, config: $ZodConfig): $ZodIssue;
declare function getSizableOrigin(input: any): "set" | "map" | "file" | "unknown";
declare function codePointLength(str: string): number;
declare function getLengthableOrigin(input: any): "array" | "string" | "unknown";
declare function parsedType(data: unknown): $ZodInvalidTypeExpected;
declare function issue(_iss: string, input: any, inst: any): $ZodRawIssue;
declare function issue(_iss: $ZodRawIssue): $ZodRawIssue;
declare function cleanEnum(obj: Record<string, EnumValue>): EnumValue[];
declare function base64ToUint8Array(base64: string): InstanceType<typeof Uint8Array>;
declare function uint8ArrayToBase64(bytes: Uint8Array): string;
declare function base64urlToUint8Array(base64url: string): InstanceType<typeof Uint8Array>;
declare function uint8ArrayToBase64url(bytes: Uint8Array): string;
declare function hexToUint8Array(hex: string): InstanceType<typeof Uint8Array>;
declare function uint8ArrayToHex(bytes: Uint8Array): string;
declare abstract class Class {
	constructor(..._args: any[]);
}
/**
 * Installs a trait's members on its prototype. Each value builds that member for the instance on first read; the built value shadows the accessor as an own property, so a detached `const { parse } = schema` keeps working.
 *
 * Call this from a `proto` initializer, which runs once per prototype — never per instance.
 */
declare function members(proto: object, table: object): void;
/** Shadows a prototype member with an own value, so a getter that builds from the instance runs once. */
declare function own<T>(inst: object, key: PropertyKey, value: T, enumerable?: boolean): T;
/** Like {@link own}, for a member that was never an own data property and has to stay out of `Object.keys`. */
declare function hide<T>(inst: object, key: PropertyKey, value: T): T;
/** Adds members a table derives from the instance: each builds on first read and shadows as own data, and assignment shadows the same way, as when these were own properties. */
declare function derived<T>(computes: {
	[K in keyof T]?: (inst: T) => T[K];
}, table: ProtoOf<T>): ProtoOf<T>;
/** A trait's prototype members: a partial view of its own interface, with `this` typed as the instance. */
type ProtoOf<T> = {
	[K in keyof T]?: (T[K] extends (...args: infer A) => infer R ? (...args: A) => R : T[K]) | undefined;
} & ThisType<T>;
/**
 * Installs a lazily-derived internal on the `_zod` prototype of `inst`'s
 * constructor, computed from the internals object itself and cached there on
 * first read. One accessor per constructor rather than one per instance.
 */
declare function defineLazyInternal<T extends {
	_zod: any;
}>(inst: T, key: string, compute: (zod: T["_zod"]) => unknown): void;
/**
 * Installs `key` on `inst`'s prototype, computed by `make` on first read and cached there as an own
 * data property. One accessor per constructor rather than one per instance, because an own accessor
 * puts every instance after the first into v8 dictionary mode. The key doubles as the sentinel.
 */
declare function installLazyProp(inst: object, key: string, make: (self: any) => unknown, enumerable: boolean): void;
/** Marks the thunk `_catch` synthesises for a constant catch value. `Function.length` cannot tell that thunk from a user callback — rest and defaulted parameters both report arity 0 — and a user callback reads `ctx.error`, whose issues only finalize correctly against the caller's per-parse error map. Provenance can say what arity cannot. A plain string key rather than `Symbol.for`, whose call at module scope no bundler can prove pure — the same shape that anchored `urlCanParse` into every build. */
declare const CONSTANT_CATCH = "~constantCatch";
/** Wraps a constant catch value in a thunk tagged with {@link CONSTANT_CATCH}. */
declare function constantCatch<T>(value: T): () => T;
declare const version: {
	readonly major: 4;
	readonly minor: 6;
	readonly patch: number;
};
interface ParseContext<T extends $ZodIssueBase = never> {
	/** Customize error messages. */
	readonly error?: $ZodErrorMap<T>;
	/** Include the `input` field in issue objects. Default `false`. */
	readonly reportInput?: boolean;
	/** Skip eval-based fast path. Default `false`. */
	readonly jitless?: boolean;
}
/** @internal */
interface ParseContextInternal<T extends $ZodIssueBase = never> extends ParseContext<T> {
	readonly async?: boolean | undefined;
	readonly direction?: "forward" | "backward";
	readonly skipChecks?: boolean;
	/** Set only by `validate`/`validateAsync`. A container may stop before its next child, never inside one, so a map entry and a tuple's fixed items parse whole. */
	readonly abortEarly?: boolean;
}
/** Gives a container cycle support: `attach` wraps its parse, and `alloc` registers the object it builds into before any child is parsed so a reference back to the same input resolves to it. */
interface $ZodMemoizer {
	attach(inst: $ZodType): void;
	guard(inst: $ZodType): void;
	alloc<T extends object>(inst: $ZodType, payload: ParsePayload, empty: T, ctx: ParseContextInternal): T;
}
interface ParsePayload<T = unknown> {
	value: T;
	issues: $ZodRawIssue[];
	/** A way to mark a whole payload as aborted. Used in codecs/pipes. */
	aborted?: boolean;
	/** @internal Set when the value came from a repeat visit to a node still being
	 * parsed. Its checks run on the node itself, against the finished value. */
	memo?: boolean | undefined;
}
type CheckFn<T> = (input: ParsePayload<T>) => util.MaybeAsync<void>;
interface $ZodTypeDef {
	type: "string" | "number" | "int" | "boolean" | "bigint" | "symbol" | "null" | "undefined" | "void" | "never" | "any" | "unknown" | "date" | "object" | "record" | "file" | "array" | "tuple" | "union" | "intersection" | "map" | "set" | "enum" | "literal" | "nullable" | "optional" | "nonoptional" | "success" | "transform" | "default" | "prefault" | "catch" | "nan" | "pipe" | "readonly" | "template_literal" | "promise" | "lazy" | "function" | "custom";
	error?: $ZodErrorMap<never> | undefined;
	checks?: $ZodCheck<never>[];
}
interface _$ZodTypeInternals {
	/** The `@zod/core` version of this schema */
	version: typeof version;
	/** Schema definition. */
	def: $ZodTypeDef;
	/** @internal Randomly generated ID for this schema. */
	/** @internal List of deferred initializers. */
	deferred: util.AnyFunc[] | undefined;
	/** @internal Parses input and runs all checks (refinements). */
	run(payload: ParsePayload<any>, ctx: ParseContextInternal): util.MaybeAsync<ParsePayload>;
	/** @internal Parses input, doesn't run checks. */
	parse(payload: ParsePayload<any>, ctx: ParseContextInternal): util.MaybeAsync<ParsePayload>;
	/** @internal  Stores identifiers for the set of traits implemented by this schema. */
	traits: Set<string>;
	/** @internal Indicates that a schema output type should be considered optional inside objects.
	 * @default Required
	 */
	/** @internal Three rungs, each strictly stronger than the last:
	 *   undefined    — required; the container may not omit this slot
	 *   "optional"   — the container may omit it; nothing is supplied in its place
	 *   "defaulted"  — the container may omit it AND this schema substitutes a value
	 * Consumers asking "may the slot be absent?" test `!== undefined`.
	 * $ZodOptional asks the stronger question and tests `=== "defaulted"`. */
	optin?: "optional" | "defaulted" | undefined;
	/** @internal */
	optout?: "optional" | undefined;
	/** @internal The set of literal values that will pass validation. Must be an exhaustive set. Used to determine optionality in z.record().
	 *
	 * Defined on: enum, const, literal, null, undefined
	 * Passthrough: optional, nullable, branded, default, catch, pipe
	 * Todo: unions?
	 */
	values?: util.PrimitiveSet | undefined;
	/** Default value bubbled up from  */
	/** @internal A set of literal discriminators used for the fast path in discriminated unions. */
	propValues?: util.PropValues | undefined;
	/** @internal This flag indicates that a schema validation can be represented with a regular expression. Used to determine allowable schemas in z.templateLiteral(). */
	pattern: RegExp | undefined;
	/** @internal The constructor function of this schema. */
	constr: new (def: any) => $ZodType;
	/** @internal A catchall object for bag metadata related to this schema. Commonly modified by checks using `onattach`. */
	bag: Record<string, unknown>;
	/** @internal The set of issues this schema might throw during type checking. */
	isst: $ZodIssueBase;
	/** @internal Subject to change, not a public API. */
	processJSONSchema?: ((ctx: ToJSONSchemaContext, json: JSONSchema$1.BaseSchema, params: ProcessParams) => void) | undefined;
	/** An optional method used to override `toJSONSchema` logic. */
	toJSONSchema?: () => unknown;
	/** @internal The parent of this schema. Only set during certain clone operations. */
	parent?: $ZodType | undefined;
}
/** @internal */
interface $ZodTypeInternals<out O = unknown, out I = unknown> extends _$ZodTypeInternals {
	/** @internal The inferred output type */
	output: O;
	/** @internal The inferred input type */
	input: I;
}
type $ZodStandardSchema<T> = StandardSchemaV1.Props<input<T>, output<T>>;
type SomeType = {
	_zod: _$ZodTypeInternals;
};
interface $ZodType<O = unknown, I = unknown, Internals extends $ZodTypeInternals<O, I> = $ZodTypeInternals<O, I>> {
	_zod: Internals;
	"~standard": $ZodStandardSchema<this>;
}
interface _$ZodType<T extends $ZodTypeInternals = $ZodTypeInternals> extends $ZodType<T["output"], T["input"], T> {
}
declare const $ZodType: $constructor<$ZodType>;
declare function standardProps(inst: $ZodType): StandardSchemaV1.Props<any, any>;
interface $ZodStringDef extends $ZodTypeDef {
	type: "string";
	coerce?: boolean;
	checks?: $ZodCheck<string>[];
}
interface $ZodStringInternals<Input> extends $ZodTypeInternals<string, Input> {
	def: $ZodStringDef;
	/** @deprecated Internal API, use with caution (not deprecated) */
	pattern: RegExp;
	/** @deprecated Internal API, use with caution (not deprecated) */
	isst: $ZodIssueInvalidType;
	bag: util.LoosePartial<{
		minimum: number;
		maximum: number;
		patterns: Set<RegExp>;
		format: string;
		contentEncoding: string;
		/** the pattern admits strings its `format` keyword forbids, so `toJSONSchema` must not emit it */
		laxFormat: boolean;
	}>;
}
interface $ZodString<Input = unknown> extends _$ZodType<$ZodStringInternals<Input>> {
}
declare const $ZodString: $constructor<$ZodString>;
interface $ZodStringFormatDef<Format extends string = string> extends $ZodStringDef, $ZodCheckStringFormatDef<Format> {
}
interface $ZodStringFormatInternals<Format extends string = string> extends $ZodStringInternals<string>, $ZodCheckStringFormatInternals {
	def: $ZodStringFormatDef<Format>;
}
interface $ZodStringFormat<Format extends string = string> extends $ZodType {
	_zod: $ZodStringFormatInternals<Format>;
}
declare const $ZodStringFormat: $constructor<$ZodStringFormat>;
interface $ZodGUIDDef extends $ZodStringFormatDef<"guid"> {
}
interface $ZodGUIDInternals extends $ZodStringFormatInternals<"guid"> {
}
interface $ZodGUID extends $ZodType {
	_zod: $ZodGUIDInternals;
}
declare const $ZodGUID: $constructor<$ZodGUID>;
interface $ZodUUIDDef extends $ZodStringFormatDef<"uuid"> {
	version?: "v1" | "v2" | "v3" | "v4" | "v5" | "v6" | "v7" | "v8";
}
interface $ZodUUIDInternals extends $ZodStringFormatInternals<"uuid"> {
	def: $ZodUUIDDef;
}
interface $ZodUUID extends $ZodType {
	_zod: $ZodUUIDInternals;
}
declare const $ZodUUID: $constructor<$ZodUUID>;
interface $ZodEmailDef extends $ZodStringFormatDef<"email"> {
}
interface $ZodEmailInternals extends $ZodStringFormatInternals<"email"> {
}
interface $ZodEmail extends $ZodType {
	_zod: $ZodEmailInternals;
}
declare const $ZodEmail: $constructor<$ZodEmail>;
interface $ZodURLDef extends $ZodStringFormatDef<"url"> {
	hostname?: RegExp | undefined;
	protocol?: RegExp | undefined;
	normalize?: boolean | undefined;
}
interface $ZodURLInternals extends $ZodStringFormatInternals<"url"> {
	def: $ZodURLDef;
}
interface $ZodURL extends $ZodType {
	_zod: $ZodURLInternals;
}
/** The `://` guard rejected the input before the URL constructor saw it. */
declare const URL_BAD_FORMAT = 1;
/** The URL parser rejected the input. */
declare const URL_UNPARSEABLE = 2;
declare function canParseURL(input: string): boolean;
declare function validateURL(trimmed: string, def: Pick<$ZodURLDef, "protocol" | "hostname" | "normalize">): URL | true | typeof URL_BAD_FORMAT | typeof URL_UNPARSEABLE;
/** Parses a URL while preserving the non-normalizing HTTP guard. */
declare function parseURLObject(trimmed: string, def: Pick<$ZodURLDef, "protocol" | "normalize">): URL | typeof URL_BAD_FORMAT | typeof URL_UNPARSEABLE;
/** The URL parser deletes every ASCII tab, LF and CR from its input before it parses, so `new URL("https://exa\nmple.com")` reports on `example.com`. Applying the same deletion to the returned value closes the half of that divergence which can move the host; the parser's other rewrite, stripping C0 controls at the edges, cannot. */
declare function stripTabAndNewline(value: string): string;
declare function urlHostnameOk(url: URL, hostname: RegExp): boolean;
declare function urlProtocolOk(url: URL, protocol: RegExp): boolean;
declare const $ZodURL: $constructor<$ZodURL>;
interface $ZodEmojiDef extends $ZodStringFormatDef<"emoji"> {
}
interface $ZodEmojiInternals extends $ZodStringFormatInternals<"emoji"> {
}
interface $ZodEmoji extends $ZodType {
	_zod: $ZodEmojiInternals;
}
declare const $ZodEmoji: $constructor<$ZodEmoji>;
interface $ZodNanoIDDef extends $ZodStringFormatDef<"nanoid"> {
	length?: number | undefined;
}
interface $ZodNanoIDInternals extends $ZodStringFormatInternals<"nanoid"> {
	def: $ZodNanoIDDef;
}
interface $ZodNanoID extends $ZodType {
	_zod: $ZodNanoIDInternals;
}
declare const $ZodNanoID: $constructor<$ZodNanoID>;
/**
 * @deprecated CUID v1 is deprecated by its authors due to information leakage
 * (timestamps embedded in the id). Use {@link $ZodCUID2} instead.
 * See https://github.com/paralleldrive/cuid.
 */
interface $ZodCUIDDef extends $ZodStringFormatDef<"cuid"> {
}
/**
 * @deprecated CUID v1 is deprecated by its authors due to information leakage
 * (timestamps embedded in the id). Use {@link $ZodCUID2} instead.
 * See https://github.com/paralleldrive/cuid.
 */
interface $ZodCUIDInternals extends $ZodStringFormatInternals<"cuid"> {
}
/**
 * @deprecated CUID v1 is deprecated by its authors due to information leakage
 * (timestamps embedded in the id). Use {@link $ZodCUID2} instead.
 * See https://github.com/paralleldrive/cuid.
 */
interface $ZodCUID extends $ZodType {
	_zod: $ZodCUIDInternals;
}
/**
 * @deprecated CUID v1 is deprecated by its authors due to information leakage
 * (timestamps embedded in the id). Use {@link $ZodCUID2} instead.
 * See https://github.com/paralleldrive/cuid.
 */
declare const $ZodCUID: $constructor<$ZodCUID>;
interface $ZodCUID2Def extends $ZodStringFormatDef<"cuid2"> {
}
interface $ZodCUID2Internals extends $ZodStringFormatInternals<"cuid2"> {
}
interface $ZodCUID2 extends $ZodType {
	_zod: $ZodCUID2Internals;
}
declare const $ZodCUID2: $constructor<$ZodCUID2>;
interface $ZodULIDDef extends $ZodStringFormatDef<"ulid"> {
}
interface $ZodULIDInternals extends $ZodStringFormatInternals<"ulid"> {
}
interface $ZodULID extends $ZodType {
	_zod: $ZodULIDInternals;
}
declare const $ZodULID: $constructor<$ZodULID>;
interface $ZodXIDDef extends $ZodStringFormatDef<"xid"> {
}
interface $ZodXIDInternals extends $ZodStringFormatInternals<"xid"> {
}
interface $ZodXID extends $ZodType {
	_zod: $ZodXIDInternals;
}
declare const $ZodXID: $constructor<$ZodXID>;
interface $ZodKSUIDDef extends $ZodStringFormatDef<"ksuid"> {
}
interface $ZodKSUIDInternals extends $ZodStringFormatInternals<"ksuid"> {
}
interface $ZodKSUID extends $ZodType {
	_zod: $ZodKSUIDInternals;
}
declare const $ZodKSUID: $constructor<$ZodKSUID>;
interface $ZodISODateTimeDef extends $ZodStringFormatDef<"datetime"> {
	precision: number | null;
	offset: boolean;
	local: boolean;
}
interface $ZodISODateTimeInternals extends $ZodStringFormatInternals {
	def: $ZodISODateTimeDef;
}
interface $ZodISODateTime extends $ZodType {
	_zod: $ZodISODateTimeInternals;
}
declare const $ZodISODateTime: $constructor<$ZodISODateTime>;
interface $ZodISODateDef extends $ZodStringFormatDef<"date"> {
}
interface $ZodISODateInternals extends $ZodStringFormatInternals<"date"> {
}
interface $ZodISODate extends $ZodType {
	_zod: $ZodISODateInternals;
}
declare const $ZodISODate: $constructor<$ZodISODate>;
interface $ZodISOTimeDef extends $ZodStringFormatDef<"time"> {
	precision?: number | null;
}
interface $ZodISOTimeInternals extends $ZodStringFormatInternals<"time"> {
	def: $ZodISOTimeDef;
}
interface $ZodISOTime extends $ZodType {
	_zod: $ZodISOTimeInternals;
}
declare const $ZodISOTime: $constructor<$ZodISOTime>;
interface $ZodISODurationDef extends $ZodStringFormatDef<"duration"> {
}
interface $ZodISODurationInternals extends $ZodStringFormatInternals<"duration"> {
}
interface $ZodISODuration extends $ZodType {
	_zod: $ZodISODurationInternals;
}
declare const $ZodISODuration: $constructor<$ZodISODuration>;
interface $ZodIPv4Def extends $ZodStringFormatDef<"ipv4"> {
	version?: "v4";
}
interface $ZodIPv4Internals extends $ZodStringFormatInternals<"ipv4"> {
	def: $ZodIPv4Def;
}
interface $ZodIPv4 extends $ZodType {
	_zod: $ZodIPv4Internals;
}
declare const $ZodIPv4: $constructor<$ZodIPv4>;
interface $ZodIPv6Def extends $ZodStringFormatDef<"ipv6"> {
	version?: "v6";
}
interface $ZodIPv6Internals extends $ZodStringFormatInternals<"ipv6"> {
	def: $ZodIPv6Def;
}
interface $ZodIPv6 extends $ZodType {
	_zod: $ZodIPv6Internals;
}
declare function isValidIPv6(value: string): boolean;
declare const $ZodIPv6: $constructor<$ZodIPv6>;
interface $ZodMACDef extends $ZodStringFormatDef<"mac"> {
	delimiter?: string;
}
interface $ZodMACInternals extends $ZodStringFormatInternals<"mac"> {
	def: $ZodMACDef;
}
interface $ZodMAC extends $ZodType {
	_zod: $ZodMACInternals;
}
declare const $ZodMAC: $constructor<$ZodMAC>;
interface $ZodCIDRv4Def extends $ZodStringFormatDef<"cidrv4"> {
	version?: "v4";
}
interface $ZodCIDRv4Internals extends $ZodStringFormatInternals<"cidrv4"> {
	def: $ZodCIDRv4Def;
}
interface $ZodCIDRv4 extends $ZodType {
	_zod: $ZodCIDRv4Internals;
}
declare const $ZodCIDRv4: $constructor<$ZodCIDRv4>;
interface $ZodCIDRv6Def extends $ZodStringFormatDef<"cidrv6"> {
	version?: "v6";
}
interface $ZodCIDRv6Internals extends $ZodStringFormatInternals<"cidrv6"> {
	def: $ZodCIDRv6Def;
}
interface $ZodCIDRv6 extends $ZodType {
	_zod: $ZodCIDRv6Internals;
}
declare function isValidCIDRv6(value: string): boolean;
declare const $ZodCIDRv6: $constructor<$ZodCIDRv6>;
declare function isValidBase64(data: string): boolean;
interface $ZodBase64Def extends $ZodStringFormatDef<"base64"> {
}
interface $ZodBase64Internals extends $ZodStringFormatInternals<"base64"> {
}
interface $ZodBase64 extends $ZodType {
	_zod: $ZodBase64Internals;
}
declare const base64Charset: RegExp;
declare const $ZodBase64: $constructor<$ZodBase64>;
declare const base64urlCharset: RegExp;
declare function isValidBase64URL(data: string): boolean;
interface $ZodBase64URLDef extends $ZodStringFormatDef<"base64url"> {
}
interface $ZodBase64URLInternals extends $ZodStringFormatInternals<"base64url"> {
}
interface $ZodBase64URL extends $ZodType {
	_zod: $ZodBase64URLInternals;
}
declare const $ZodBase64URL: $constructor<$ZodBase64URL>;
interface $ZodE164Def extends $ZodStringFormatDef<"e164"> {
}
interface $ZodE164Internals extends $ZodStringFormatInternals<"e164"> {
}
interface $ZodE164 extends $ZodType {
	_zod: $ZodE164Internals;
}
declare const $ZodE164: $constructor<$ZodE164>;
declare function isValidCreditCard(input: string): boolean;
interface $ZodCreditCardDef extends $ZodStringFormatDef<"credit_card"> {
}
interface $ZodCreditCardInternals extends $ZodStringFormatInternals<"credit_card"> {
	def: $ZodCreditCardDef;
}
interface $ZodCreditCard extends $ZodType {
	_zod: $ZodCreditCardInternals;
}
declare const $ZodCreditCard: $constructor<$ZodCreditCard>;
declare function isValidIBAN(input: string): boolean;
interface $ZodIBANDef extends $ZodStringFormatDef<"iban"> {
}
interface $ZodIBANInternals extends $ZodStringFormatInternals<"iban"> {
	def: $ZodIBANDef;
}
interface $ZodIBAN extends $ZodType {
	_zod: $ZodIBANInternals;
}
declare const $ZodIBAN: $constructor<$ZodIBAN>;
declare function isValidJWT(token: string, algorithm?: util.JWTAlgorithm | null): boolean;
interface $ZodJWTDef extends $ZodStringFormatDef<"jwt"> {
	alg?: util.JWTAlgorithm | undefined;
}
interface $ZodJWTInternals extends $ZodStringFormatInternals<"jwt"> {
	def: $ZodJWTDef;
}
interface $ZodJWT extends $ZodType {
	_zod: $ZodJWTInternals;
}
declare const $ZodJWT: $constructor<$ZodJWT>;
interface $ZodCustomStringFormatDef<Format extends string = string> extends $ZodStringFormatDef<Format> {
	fn: (val: string) => unknown;
}
interface $ZodCustomStringFormatInternals<Format extends string = string> extends $ZodStringFormatInternals<Format> {
	def: $ZodCustomStringFormatDef<Format>;
}
interface $ZodCustomStringFormat<Format extends string = string> extends $ZodStringFormat<Format> {
	_zod: $ZodCustomStringFormatInternals<Format>;
}
declare const $ZodCustomStringFormat: $constructor<$ZodCustomStringFormat>;
interface $ZodNumberDef extends $ZodTypeDef {
	type: "number";
	coerce?: boolean;
}
interface $ZodNumberInternals<Input = unknown> extends $ZodTypeInternals<number, Input> {
	def: $ZodNumberDef;
	/** @deprecated Internal API, use with caution (not deprecated) */
	pattern: RegExp;
	/** @deprecated Internal API, use with caution (not deprecated) */
	isst: $ZodIssueInvalidType;
	bag: util.LoosePartial<{
		minimum: number;
		maximum: number;
		exclusiveMinimum: number;
		exclusiveMaximum: number;
		format: string;
		pattern: RegExp;
	}>;
}
interface $ZodNumber<Input = unknown> extends $ZodType {
	_zod: $ZodNumberInternals<Input>;
}
declare const $ZodNumber: $constructor<$ZodNumber>;
interface $ZodNumberFormatDef<Format extends $ZodNumberFormats = $ZodNumberFormats> extends $ZodNumberDef, $ZodCheckNumberFormatDef<Format> {
}
interface $ZodNumberFormatInternals<Format extends $ZodNumberFormats = $ZodNumberFormats> extends $ZodNumberInternals<number>, $ZodCheckNumberFormatInternals<Format> {
	def: $ZodNumberFormatDef<Format>;
	isst: $ZodIssueInvalidType;
}
interface $ZodNumberFormat<Format extends $ZodNumberFormats = $ZodNumberFormats> extends $ZodType {
	_zod: $ZodNumberFormatInternals<Format>;
}
declare const $ZodNumberFormat: $constructor<$ZodNumberFormat>;
interface $ZodBooleanDef extends $ZodTypeDef {
	type: "boolean";
	coerce?: boolean;
	checks?: $ZodCheck<boolean>[];
}
interface $ZodBooleanInternals<T = unknown> extends $ZodTypeInternals<boolean, T> {
	pattern: RegExp;
	def: $ZodBooleanDef;
	isst: $ZodIssueInvalidType;
}
interface $ZodBoolean<T = unknown> extends $ZodType {
	_zod: $ZodBooleanInternals<T>;
}
declare const $ZodBoolean: $constructor<$ZodBoolean>;
interface $ZodBigIntDef extends $ZodTypeDef {
	type: "bigint";
	coerce?: boolean;
}
interface $ZodBigIntInternals<T = unknown> extends $ZodTypeInternals<bigint, T> {
	pattern: RegExp;
	/** @internal Internal API, use with caution */
	def: $ZodBigIntDef;
	isst: $ZodIssueInvalidType;
	bag: util.LoosePartial<{
		minimum: bigint;
		maximum: bigint;
		format: string;
	}>;
}
interface $ZodBigInt<T = unknown> extends $ZodType {
	_zod: $ZodBigIntInternals<T>;
}
declare const $ZodBigInt: $constructor<$ZodBigInt>;
interface $ZodBigIntFormatDef<Format extends $ZodBigIntFormats = $ZodBigIntFormats> extends $ZodBigIntDef, $ZodCheckBigIntFormatDef<Format> {
	check: "bigint_format";
}
interface $ZodBigIntFormatInternals<Format extends $ZodBigIntFormats = $ZodBigIntFormats> extends $ZodBigIntInternals<bigint>, $ZodCheckBigIntFormatInternals<Format> {
	def: $ZodBigIntFormatDef<Format>;
}
interface $ZodBigIntFormat<Format extends $ZodBigIntFormats = $ZodBigIntFormats> extends $ZodType {
	_zod: $ZodBigIntFormatInternals<Format>;
}
declare const $ZodBigIntFormat: $constructor<$ZodBigIntFormat>;
interface $ZodSymbolDef extends $ZodTypeDef {
	type: "symbol";
}
interface $ZodSymbolInternals extends $ZodTypeInternals<symbol, symbol> {
	def: $ZodSymbolDef;
	isst: $ZodIssueInvalidType;
}
interface $ZodSymbol extends $ZodType {
	_zod: $ZodSymbolInternals;
}
declare const $ZodSymbol: $constructor<$ZodSymbol>;
interface $ZodUndefinedDef extends $ZodTypeDef {
	type: "undefined";
}
interface $ZodUndefinedInternals extends $ZodTypeInternals<undefined, undefined> {
	pattern: RegExp;
	def: $ZodUndefinedDef;
	values: util.PrimitiveSet;
	isst: $ZodIssueInvalidType;
}
interface $ZodUndefined extends $ZodType {
	_zod: $ZodUndefinedInternals;
}
declare const $ZodUndefined: $constructor<$ZodUndefined>;
interface $ZodNullDef extends $ZodTypeDef {
	type: "null";
}
interface $ZodNullInternals extends $ZodTypeInternals<null, null> {
	pattern: RegExp;
	def: $ZodNullDef;
	values: util.PrimitiveSet;
	isst: $ZodIssueInvalidType;
}
interface $ZodNull extends $ZodType {
	_zod: $ZodNullInternals;
}
declare const $ZodNull: $constructor<$ZodNull>;
interface $ZodAnyDef extends $ZodTypeDef {
	type: "any";
}
interface $ZodAnyInternals extends $ZodTypeInternals<any, any> {
	def: $ZodAnyDef;
	isst: never;
}
interface $ZodAny extends $ZodType {
	_zod: $ZodAnyInternals;
}
declare const $ZodAny: $constructor<$ZodAny>;
interface $ZodUnknownDef extends $ZodTypeDef {
	type: "unknown";
}
interface $ZodUnknownInternals extends $ZodTypeInternals<unknown, unknown> {
	def: $ZodUnknownDef;
	isst: never;
}
interface $ZodUnknown extends $ZodType {
	_zod: $ZodUnknownInternals;
}
declare const $ZodUnknown: $constructor<$ZodUnknown>;
interface $ZodNeverDef extends $ZodTypeDef {
	type: "never";
}
interface $ZodNeverInternals extends $ZodTypeInternals<never, never> {
	def: $ZodNeverDef;
	isst: $ZodIssueInvalidType;
}
interface $ZodNever extends $ZodType {
	_zod: $ZodNeverInternals;
}
declare const $ZodNever: $constructor<$ZodNever>;
interface $ZodVoidDef extends $ZodTypeDef {
	type: "void";
}
interface $ZodVoidInternals extends $ZodTypeInternals<void, void> {
	def: $ZodVoidDef;
	isst: $ZodIssueInvalidType;
}
interface $ZodVoid extends $ZodType {
	_zod: $ZodVoidInternals;
}
declare const $ZodVoid: $constructor<$ZodVoid>;
interface $ZodDateDef extends $ZodTypeDef {
	type: "date";
	coerce?: boolean;
}
interface $ZodDateInternals<T = unknown> extends $ZodTypeInternals<Date, T> {
	def: $ZodDateDef;
	isst: $ZodIssueInvalidType;
	bag: util.LoosePartial<{
		minimum: Date;
		maximum: Date;
		format: string;
	}>;
}
interface $ZodDate<T = unknown> extends $ZodType {
	_zod: $ZodDateInternals<T>;
}
declare const $ZodDate: $constructor<$ZodDate>;
interface $ZodArrayDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "array";
	element: T;
}
interface $ZodArrayInternals<T extends SomeType = $ZodType> extends _$ZodTypeInternals {
	def: $ZodArrayDef<T>;
	isst: $ZodIssueInvalidType;
	output: output<T>[];
	input: input<T>[];
}
interface $ZodArray<T extends SomeType = $ZodType> extends $ZodType<any, any, $ZodArrayInternals<T>> {
}
declare const $ZodArray: $constructor<$ZodArray>;
type OptionalOutSchema = {
	_zod: {
		optout: "optional";
	};
};
type OptionalInSchema = {
	_zod: {
		optin: "optional" | "defaulted";
	};
};
type $InferObjectOutput<T extends $ZodLooseShape, Extra extends Record<string, unknown>> = string extends keyof T ? util.IsAny<T[keyof T]> extends true ? Record<string, unknown> : {
	[k in string]: output<T[keyof T]>;
} : keyof (T & Extra) extends never ? Record<string, never> : util.Prettify<{
	-readonly [k in keyof T as T[k] extends OptionalOutSchema ? never : k]: T[k]["_zod"]["output"];
} & {
	-readonly [k in keyof T as T[k] extends OptionalOutSchema ? k : never]?: T[k]["_zod"]["output"];
} & Extra>;
type $InferObjectInput<T extends $ZodLooseShape, Extra extends Record<string, unknown>> = string extends keyof T ? util.IsAny<T[keyof T]> extends true ? Record<string, unknown> : {
	[k in string]: input<T[keyof T]>;
} : keyof (T & Extra) extends never ? Record<string, never> : util.Prettify<{
	-readonly [k in keyof T as T[k] extends OptionalInSchema ? never : k]: T[k]["_zod"]["input"];
} & {
	-readonly [k in keyof T as T[k] extends OptionalInSchema ? k : never]?: T[k]["_zod"]["input"];
} & Extra>;
type $ZodObjectConfig = {
	out: Record<string, unknown>;
	in: Record<string, unknown>;
};
type $loose = {
	out: Record<string, unknown>;
	in: Record<string, unknown>;
};
type $strict = {
	out: {};
	in: {};
};
type $strip = {
	out: {};
	in: {};
};
type $catchall<T extends SomeType> = {
	out: {
		[k: string]: output<T>;
	};
	in: {
		[k: string]: input<T>;
	};
};
type $ZodShape = Readonly<{
	[k: string]: $ZodType;
}>;
interface $ZodObjectDef<Shape extends $ZodShape = $ZodShape> extends $ZodTypeDef {
	type: "object";
	shape: Shape;
	catchall?: $ZodType | undefined;
}
interface $ZodObjectInternals<
/** @ts-ignore Cast variance */
out Shape extends $ZodShape = $ZodShape, out Config extends $ZodObjectConfig = $ZodObjectConfig> extends _$ZodTypeInternals {
	def: $ZodObjectDef<Shape>;
	config: Config;
	isst: $ZodIssueInvalidType | $ZodIssueUnrecognizedKeys;
	propValues: util.PropValues;
	output: $InferObjectOutput<Shape, Config["out"]>;
	input: $InferObjectInput<Shape, Config["in"]>;
	optin?: "optional" | undefined;
	optout?: "optional" | undefined;
}
type $ZodLooseShape = Record<string, any>;
interface $ZodObject<
/** @ts-ignore Cast variance */
out Shape extends Readonly<$ZodShape> = Readonly<$ZodShape>, out Params extends $ZodObjectConfig = $ZodObjectConfig> extends $ZodType<any, any, $ZodObjectInternals<Shape, Params>> {
}
declare const $ZodObject: $constructor<$ZodObject>;
declare const $ZodObjectJIT: $constructor<$ZodObject>;
type $InferUnionOutput<T extends SomeType> = T extends any ? output<T> : never;
type $InferUnionInput<T extends SomeType> = T extends any ? input<T> : never;
interface $ZodUnionDef<Options extends readonly SomeType[] = readonly $ZodType[]> extends $ZodTypeDef {
	type: "union";
	options: Options;
	inclusive?: boolean;
}
type IsOptionalIn<T extends SomeType> = T extends OptionalInSchema ? true : false;
type IsOptionalOut<T extends SomeType> = T extends OptionalOutSchema ? true : false;
interface $ZodUnionInternals<T extends readonly SomeType[] = readonly $ZodType[]> extends _$ZodTypeInternals {
	def: $ZodUnionDef<T>;
	isst: $ZodIssueInvalidUnion;
	pattern: T[number]["_zod"]["pattern"];
	values: T[number]["_zod"]["values"];
	output: $InferUnionOutput<T[number]>;
	input: $InferUnionInput<T[number]>;
	optin: IsOptionalIn<T[number]> extends false ? "optional" | "defaulted" | undefined : "optional" | "defaulted";
	optout: IsOptionalOut<T[number]> extends false ? "optional" | undefined : "optional";
}
interface $ZodUnion<T extends readonly SomeType[] = readonly $ZodType[]> extends $ZodType<any, any, $ZodUnionInternals<T>> {
	_zod: $ZodUnionInternals<T>;
}
declare const $ZodUnion: $constructor<$ZodUnion>;
interface $ZodXorInternals<T extends readonly SomeType[] = readonly $ZodType[]> extends $ZodUnionInternals<T> {
}
interface $ZodXor<T extends readonly SomeType[] = readonly $ZodType[]> extends $ZodType<any, any, $ZodXorInternals<T>> {
	_zod: $ZodXorInternals<T>;
}
declare const $ZodXor: $constructor<$ZodXor>;
interface $ZodDiscriminatedUnionDef<Options extends readonly SomeType[] = readonly $ZodType[], Disc extends string = string> extends $ZodUnionDef<Options> {
	discriminator: Disc;
	unionFallback?: boolean;
}
interface $ZodDiscriminatedUnionInternals<Options extends readonly SomeType[] = readonly $ZodType[], Disc extends string = string> extends $ZodUnionInternals<Options> {
	def: $ZodDiscriminatedUnionDef<Options, Disc>;
	propValues: util.PropValues;
	bag: util.LoosePartial<{
		optionsMap: Map<util.Primitive, $ZodType | null>;
	}>;
}
/** The discriminator values a member of `Options` can declare. An omittable discriminator contributes `undefined`, matching what `propValues` claims for it. */
type $DiscriminatorValue<Options extends readonly SomeType[], Disc extends string> = {
	[I in keyof Options]: Options[I] extends {
		_zod: {
			output: infer Out;
		};
	} ? Disc extends keyof Out ? Out[Disc] : never : never;
}[number];
/** The member of `Options` that declares `V`. */
type $DiscriminatedOption<Options extends readonly SomeType[], Disc extends string, V> = {
	[I in keyof Options]: Options[I] extends {
		_zod: {
			output: infer Out;
		};
	} ? Disc extends keyof Out ? V extends Out[Disc] ? Options[I] : never : never : never;
}[number];
/** Returns the option whose discriminator claims `value`, or throws if ambiguous. */
declare function getDiscriminatedOption<Options extends readonly SomeType[], Disc extends string, const V extends $DiscriminatorValue<Options, Disc>>(union: $ZodDiscriminatedUnion<Options, Disc>, value: V): $DiscriminatedOption<Options, Disc, V>;
interface $ZodDiscriminatedUnion<Options extends readonly SomeType[] = readonly $ZodType[], Disc extends string = string> extends $ZodType {
	_zod: $ZodDiscriminatedUnionInternals<Options, Disc>;
}
declare const $ZodDiscriminatedUnion: $constructor<$ZodDiscriminatedUnion>;
interface $ZodIntersectionDef<Left extends SomeType = $ZodType, Right extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "intersection";
	left: Left;
	right: Right;
}
interface $ZodIntersectionInternals<A extends SomeType = $ZodType, B extends SomeType = $ZodType> extends _$ZodTypeInternals {
	def: $ZodIntersectionDef<A, B>;
	isst: never;
	optin: A["_zod"]["optin"] | B["_zod"]["optin"];
	optout: A["_zod"]["optout"] | B["_zod"]["optout"];
	output: output<A> & output<B>;
	input: input<A> & input<B>;
}
interface $ZodIntersection<A extends SomeType = $ZodType, B extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodIntersectionInternals<A, B>;
}
declare const $ZodIntersection: $constructor<$ZodIntersection>;
declare function mergeValues(a: any, b: any): {
	valid: true;
	data: any;
} | {
	valid: false;
	mergeErrorPath: (string | number)[];
};
interface $ZodTupleDef<T extends util.TupleItems = readonly $ZodType[], Rest extends SomeType | null = $ZodType | null> extends $ZodTypeDef {
	type: "tuple";
	items: T;
	rest: Rest;
}
type $InferTupleInputType<T extends util.TupleItems, Rest extends SomeType | null> = [
	...TupleInputTypeWithOptionals<T>,
	...(Rest extends SomeType ? input<Rest>[] : [
	])
];
type TupleInputTypeNoOptionals<T extends util.TupleItems> = {
	[k in keyof T]: input<T[k]>;
};
type TupleInputTypeWithOptionals<T extends util.TupleItems> = T extends readonly [
	...infer Prefix extends SomeType[],
	infer Tail extends SomeType
] ? Tail["_zod"]["optin"] extends "optional" | "defaulted" ? [
	...TupleInputTypeWithOptionals<Prefix>,
	input<Tail>?
] : TupleInputTypeNoOptionals<T> : [
];
type $InferTupleOutputType<T extends util.TupleItems, Rest extends SomeType | null> = [
	...TupleOutputTypeWithOptionals<T>,
	...(Rest extends SomeType ? output<Rest>[] : [
	])
];
type TupleOutputTypeNoOptionals<T extends util.TupleItems> = {
	[k in keyof T]: output<T[k]>;
};
type TupleOutputTypeWithOptionals<T extends util.TupleItems> = T extends readonly [
	...infer Prefix extends SomeType[],
	infer Tail extends SomeType
] ? Tail["_zod"]["optout"] extends "optional" ? [
	...TupleOutputTypeWithOptionals<Prefix>,
	output<Tail>?
] : TupleOutputTypeNoOptionals<T> : [
];
interface $ZodTupleInternals<T extends util.TupleItems = readonly $ZodType[], Rest extends SomeType | null = $ZodType | null> extends _$ZodTypeInternals {
	def: $ZodTupleDef<T, Rest>;
	isst: $ZodIssueInvalidType | $ZodIssueTooBig<unknown[]> | $ZodIssueTooSmall<unknown[]>;
	output: $InferTupleOutputType<T, Rest>;
	input: $InferTupleInputType<T, Rest>;
}
interface $ZodTuple<T extends util.TupleItems = readonly $ZodType[], Rest extends SomeType | null = $ZodType | null> extends $ZodType {
	_zod: $ZodTupleInternals<T, Rest>;
}
declare const $ZodTuple: $constructor<$ZodTuple>;
type $ZodRecordKey = $ZodType<string | number | symbol, unknown>;
interface $ZodRecordDef<Key extends $ZodRecordKey = $ZodRecordKey, Value extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "record";
	keyType: Key;
	valueType: Value;
	/** @default "strict" - errors on keys not matching keyType. "loose" passes through non-matching keys unchanged. */
	mode?: "strict" | "loose";
	partial?: boolean;
}
type $InferZodRecordOutput<Key extends $ZodRecordKey = $ZodRecordKey, Value extends SomeType = $ZodType> = Key extends $partial ? Partial<Record<output<Key>, output<Value>>> : Record<output<Key>, output<Value>>;
type $InferZodRecordInput<Key extends $ZodRecordKey = $ZodRecordKey, Value extends SomeType = $ZodType> = Key extends $partial ? Partial<Record<input<Key> & PropertyKey, input<Value>>> : [
	Value
] extends [
	OptionalInSchema
] ? Partial<Record<input<Key> & PropertyKey, input<Value>>> : Record<input<Key> & PropertyKey, input<Value>>;
interface $ZodRecordInternals<Key extends $ZodRecordKey = $ZodRecordKey, Value extends SomeType = $ZodType> extends $ZodTypeInternals {
	def: $ZodRecordDef<Key, Value>;
	output: $InferZodRecordOutput<Key, Value>;
	input: $InferZodRecordInput<Key, Value>;
	isst: $ZodIssueInvalidType | $ZodIssueInvalidKey<Record<PropertyKey, unknown>>;
	optin?: "optional" | undefined;
	optout?: "optional" | undefined;
}
type $partial = {
	"~~partial": true;
};
interface $ZodRecord<Key extends $ZodRecordKey = $ZodRecordKey, Value extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodRecordInternals<Key, Value>;
}
declare const $ZodRecord: $constructor<$ZodRecord>;
interface $ZodMapDef<Key extends SomeType = $ZodType, Value extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "map";
	keyType: Key;
	valueType: Value;
}
interface $ZodMapInternals<Key extends SomeType = $ZodType, Value extends SomeType = $ZodType> extends $ZodTypeInternals<Map<output<Key>, output<Value>>, Map<input<Key>, input<Value>>> {
	def: $ZodMapDef<Key, Value>;
	isst: $ZodIssueInvalidType | $ZodIssueInvalidKey | $ZodIssueInvalidElement<unknown>;
	optin?: "optional" | undefined;
	optout?: "optional" | undefined;
}
interface $ZodMap<Key extends SomeType = $ZodType, Value extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodMapInternals<Key, Value>;
}
declare const $ZodMap: $constructor<$ZodMap>;
interface $ZodSetDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "set";
	valueType: T;
}
interface $ZodSetInternals<T extends SomeType = $ZodType> extends $ZodTypeInternals<Set<output<T>>, Set<input<T>>> {
	def: $ZodSetDef<T>;
	isst: $ZodIssueInvalidType;
	optin?: "optional" | undefined;
	optout?: "optional" | undefined;
}
interface $ZodSet<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodSetInternals<T>;
}
declare const $ZodSet: $constructor<$ZodSet>;
type $InferEnumOutput<T extends util.EnumLike> = T[keyof T] & {};
type $InferEnumInput<T extends util.EnumLike> = T[keyof T] & {};
interface $ZodEnumDef<T extends util.EnumLike = util.EnumLike> extends $ZodTypeDef {
	type: "enum";
	entries: T;
}
interface $ZodEnumInternals<
/** @ts-ignore Cast variance */
out T extends util.EnumLike = util.EnumLike> extends $ZodTypeInternals<$InferEnumOutput<T>, $InferEnumInput<T>> {
	def: $ZodEnumDef<T>;
	/** @deprecated Internal API, use with caution (not deprecated) */
	values: util.PrimitiveSet;
	/** @deprecated Internal API, use with caution (not deprecated) */
	pattern: RegExp;
	isst: $ZodIssueInvalidValue;
}
interface $ZodEnum<T extends util.EnumLike = util.EnumLike> extends $ZodType {
	_zod: $ZodEnumInternals<T>;
}
declare const $ZodEnum: $constructor<$ZodEnum>;
interface $ZodLiteralDef<T extends util.Literal> extends $ZodTypeDef {
	type: "literal";
	values: T[];
}
interface $ZodLiteralInternals<T extends util.Literal = util.Literal> extends $ZodTypeInternals<T, T> {
	def: $ZodLiteralDef<T>;
	values: Set<T>;
	pattern: RegExp;
	isst: $ZodIssueInvalidValue;
}
interface $ZodLiteral<T extends util.Literal = util.Literal> extends $ZodType {
	_zod: $ZodLiteralInternals<T>;
}
declare const $ZodLiteral: $constructor<$ZodLiteral>;
type _File$1 = typeof globalThis extends {
	File: infer F extends new (...args: any[]) => any;
} ? InstanceType<F> : {};
/** Do not reference this directly. */
interface File$1 extends _File$1 {
	readonly type: string;
	readonly size: number;
}
interface $ZodFileDef extends $ZodTypeDef {
	type: "file";
}
interface $ZodFileInternals extends $ZodTypeInternals<File$1, File$1> {
	def: $ZodFileDef;
	isst: $ZodIssueInvalidType;
	bag: util.LoosePartial<{
		minimum: number;
		maximum: number;
		mime: util.MimeTypes[];
	}>;
}
interface $ZodFile extends $ZodType {
	_zod: $ZodFileInternals;
}
declare const $ZodFile: $constructor<$ZodFile>;
interface $ZodTransformDef extends $ZodTypeDef {
	type: "transform";
	transform: (input: unknown, payload: ParsePayload<unknown>) => util.MaybeAsync<unknown>;
}
interface $ZodTransformInternals<O = unknown, I = unknown> extends $ZodTypeInternals<O, I> {
	def: $ZodTransformDef;
	isst: never;
}
interface $ZodTransform<O = unknown, I = unknown> extends $ZodType {
	_zod: $ZodTransformInternals<O, I>;
}
declare const $ZodTransform: $constructor<$ZodTransform>;
interface $ZodOptionalDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "optional";
	innerType: T;
}
interface $ZodOptionalInternals<T extends SomeType = $ZodType> extends $ZodTypeInternals<output<T> | undefined, input<T> | undefined> {
	def: $ZodOptionalDef<T>;
	optin: "optional" | "defaulted";
	optout: "optional";
	isst: never;
	values: T["_zod"]["values"];
	pattern: T["_zod"]["pattern"];
}
interface $ZodOptional<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodOptionalInternals<T>;
}
declare const $ZodOptional: $constructor<$ZodOptional>;
interface $ZodExactOptionalDef<T extends SomeType = $ZodType> extends $ZodOptionalDef<T> {
}
interface $ZodExactOptionalInternals<T extends SomeType = $ZodType> extends $ZodOptionalInternals<T> {
	def: $ZodExactOptionalDef<T>;
	output: output<T>;
	input: input<T>;
}
interface $ZodExactOptional<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodExactOptionalInternals<T>;
}
declare const $ZodExactOptional: $constructor<$ZodExactOptional>;
interface $ZodNullableDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "nullable";
	innerType: T;
}
interface $ZodNullableInternals<T extends SomeType = $ZodType> extends $ZodTypeInternals<output<T> | null, input<T> | null> {
	def: $ZodNullableDef<T>;
	optin: T["_zod"]["optin"];
	optout: T["_zod"]["optout"];
	isst: never;
	values: T["_zod"]["values"];
	pattern: T["_zod"]["pattern"];
}
interface $ZodNullable<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodNullableInternals<T>;
}
declare const $ZodNullable: $constructor<$ZodNullable>;
interface $ZodDefaultDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "default";
	innerType: T;
	/** The default value. May be a getter. */
	defaultValue: util.NoUndefined<output<T>>;
}
interface $ZodDefaultInternals<T extends SomeType = $ZodType> extends $ZodTypeInternals<util.NoUndefined<output<T>>, input<T> | undefined> {
	def: $ZodDefaultDef<T>;
	optin: "defaulted";
	optout?: "optional" | undefined;
	isst: never;
	values: T["_zod"]["values"];
}
interface $ZodDefault<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodDefaultInternals<T>;
}
declare const $ZodDefault: $constructor<$ZodDefault>;
interface $ZodPrefaultDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "prefault";
	innerType: T;
	/** The default value. May be a getter. */
	defaultValue: input<T>;
}
interface $ZodPrefaultInternals<T extends SomeType = $ZodType> extends $ZodTypeInternals<output<T>, input<T> | undefined> {
	def: $ZodPrefaultDef<T>;
	optin: "defaulted";
	optout?: "optional" | undefined;
	isst: never;
	values: T["_zod"]["values"];
}
interface $ZodPrefault<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodPrefaultInternals<T>;
}
declare const $ZodPrefault: $constructor<$ZodPrefault>;
interface $ZodNonOptionalDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "nonoptional";
	innerType: T;
}
interface $ZodNonOptionalInternals<T extends SomeType = $ZodType> extends $ZodTypeInternals<util.NoUndefined<output<T>>, util.NoUndefined<input<T>>> {
	def: $ZodNonOptionalDef<T>;
	isst: $ZodIssueInvalidType;
	values: T["_zod"]["values"];
	optin: "optional" | undefined;
	optout: "optional" | undefined;
}
interface $ZodNonOptional<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodNonOptionalInternals<T>;
}
declare const $ZodNonOptional: $constructor<$ZodNonOptional>;
interface $ZodSuccessDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "success";
	innerType: T;
}
interface $ZodSuccessInternals<T extends SomeType = $ZodType> extends $ZodTypeInternals<boolean, input<T>> {
	def: $ZodSuccessDef<T>;
	isst: never;
	optin: T["_zod"]["optin"];
	optout: "optional" | undefined;
}
interface $ZodSuccess<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodSuccessInternals<T>;
}
declare const $ZodSuccess: $constructor<$ZodSuccess>;
interface $ZodCatchCtx extends ParsePayload {
	/** @deprecated Use `ctx.issues` */
	error: {
		issues: $ZodIssue[];
	};
	/** @deprecated Use `ctx.value` */
	input: unknown;
}
interface $ZodCatchDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "catch";
	innerType: T;
	catchValue: (ctx: $ZodCatchCtx) => unknown;
}
interface $ZodCatchInternals<T extends SomeType = $ZodType> extends $ZodTypeInternals<output<T>, input<T>> {
	def: $ZodCatchDef<T>;
	optin: T["_zod"]["optin"];
	optout: T["_zod"]["optout"];
	isst: never;
	values: T["_zod"]["values"];
}
interface $ZodCatch<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodCatchInternals<T>;
}
declare const $ZodCatch: $constructor<$ZodCatch>;
interface $ZodNaNDef extends $ZodTypeDef {
	type: "nan";
}
interface $ZodNaNInternals extends $ZodTypeInternals<number, number> {
	def: $ZodNaNDef;
	isst: $ZodIssueInvalidType;
}
interface $ZodNaN extends $ZodType {
	_zod: $ZodNaNInternals;
}
declare const $ZodNaN: $constructor<$ZodNaN>;
interface $ZodPipeDef<A extends SomeType = $ZodType, B extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "pipe";
	in: A;
	out: B;
	/** Only defined inside $ZodCodec instances. */
	transform?: (value: output<A>, payload: ParsePayload<output<A>>) => util.MaybeAsync<input<B>>;
	/** Only defined inside $ZodCodec instances. */
	reverseTransform?: (value: input<B>, payload: ParsePayload<input<B>>) => util.MaybeAsync<output<A>>;
}
interface $ZodPipeInternals<A extends SomeType = $ZodType, B extends SomeType = $ZodType> extends $ZodTypeInternals<output<B>, input<A>> {
	def: $ZodPipeDef<A, B>;
	isst: never;
	values: A["_zod"]["values"];
	optin: A["_zod"]["optin"];
	optout: B["_zod"]["optout"];
	propValues: A["_zod"]["propValues"];
}
interface $ZodPipe<A extends SomeType = $ZodType, B extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodPipeInternals<A, B>;
}
declare const $ZodPipe: $constructor<$ZodPipe>;
interface $ZodCodecDef<A extends SomeType = $ZodType, B extends SomeType = $ZodType> extends $ZodPipeDef<A, B> {
	transform: (value: output<A>, payload: ParsePayload<output<A>>) => util.MaybeAsync<input<B>>;
	reverseTransform: (value: input<B>, payload: ParsePayload<input<B>>) => util.MaybeAsync<output<A>>;
}
interface $ZodCodecInternals<A extends SomeType = $ZodType, B extends SomeType = $ZodType> extends $ZodTypeInternals<output<B>, input<A>> {
	def: $ZodCodecDef<A, B>;
	isst: never;
	values: A["_zod"]["values"];
	optin: A["_zod"]["optin"];
	optout: B["_zod"]["optout"];
	propValues: A["_zod"]["propValues"];
}
interface $ZodCodec<A extends SomeType = $ZodType, B extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodCodecInternals<A, B>;
}
declare const $ZodCodec: $constructor<$ZodCodec>;
interface $ZodPreprocessDef<B extends SomeType = $ZodType, I = unknown> extends $ZodPipeDef<$ZodTransform<unknown, I>, B> {
	in: $ZodTransform<unknown, I>;
	out: B;
}
interface $ZodPreprocessInternals<B extends SomeType = $ZodType, I = unknown> extends $ZodPipeInternals<$ZodTransform<unknown, I>, B> {
	def: $ZodPreprocessDef<B, I>;
	optin: B["_zod"]["optin"];
	optout: B["_zod"]["optout"];
}
interface $ZodPreprocess<B extends SomeType = $ZodType, I = unknown> extends $ZodPipe<$ZodTransform<unknown, I>, B> {
	_zod: $ZodPreprocessInternals<B, I>;
}
declare const $ZodPreprocess: $constructor<$ZodPreprocess>;
interface $ZodReadonlyDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "readonly";
	innerType: T;
}
interface $ZodReadonlyInternals<T extends SomeType = $ZodType> extends $ZodTypeInternals<util.MakeReadonly<output<T>>, util.MakeReadonly<input<T>>> {
	def: $ZodReadonlyDef<T>;
	optin: T["_zod"]["optin"];
	optout: T["_zod"]["optout"];
	isst: never;
	propValues: T["_zod"]["propValues"];
	values: T["_zod"]["values"];
}
interface $ZodReadonly<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodReadonlyInternals<T>;
}
declare const $ZodReadonly: $constructor<$ZodReadonly>;
interface $ZodTemplateLiteralDef extends $ZodTypeDef {
	type: "template_literal";
	parts: $ZodTemplateLiteralPart[];
	format?: string | undefined;
}
interface $ZodTemplateLiteralInternals<Template extends string = string> extends $ZodTypeInternals<Template, Template> {
	pattern: RegExp;
	def: $ZodTemplateLiteralDef;
	isst: $ZodIssueInvalidType;
}
interface $ZodTemplateLiteral<Template extends string = string> extends $ZodType {
	_zod: $ZodTemplateLiteralInternals<Template>;
}
type LiteralPart = Exclude<util.Literal, symbol>;
interface SchemaPartInternals extends $ZodTypeInternals<LiteralPart, LiteralPart> {
	pattern: RegExp;
}
interface SchemaPart extends $ZodType {
	_zod: SchemaPartInternals;
}
type $ZodTemplateLiteralPart = LiteralPart | SchemaPart;
type UndefinedToEmptyString<T> = T extends undefined ? "" : T;
type AppendToTemplateLiteral<Template extends string, Suffix extends LiteralPart | $ZodType> = Suffix extends LiteralPart ? `${Template}${UndefinedToEmptyString<Suffix>}` : Suffix extends $ZodType ? `${Template}${output<Suffix> extends infer T extends LiteralPart ? UndefinedToEmptyString<T> : never}` : never;
type ConcatenateTupleOfStrings<T extends string[]> = T extends [
	infer First extends string,
	...infer Rest extends string[]
] ? Rest extends string[] ? First extends "" ? ConcatenateTupleOfStrings<Rest> : `${First}${ConcatenateTupleOfStrings<Rest>}` : never : "";
type ConvertPartsToStringTuple<Parts extends $ZodTemplateLiteralPart[]> = {
	[K in keyof Parts]: Parts[K] extends LiteralPart ? `${UndefinedToEmptyString<Parts[K]>}` : Parts[K] extends $ZodType ? `${output<Parts[K]> extends infer T extends LiteralPart ? UndefinedToEmptyString<T> : never}` : never;
};
type ToTemplateLiteral<Parts extends $ZodTemplateLiteralPart[]> = ConcatenateTupleOfStrings<ConvertPartsToStringTuple<Parts>>;
type $PartsToTemplateLiteral<Parts extends $ZodTemplateLiteralPart[]> = [
] extends Parts ? `` : Parts extends [
	...infer Rest,
	infer Last extends $ZodTemplateLiteralPart
] ? Rest extends $ZodTemplateLiteralPart[] ? AppendToTemplateLiteral<$PartsToTemplateLiteral<Rest>, Last> : never : never;
declare const $ZodTemplateLiteral: $constructor<$ZodTemplateLiteral>;
type $ZodFunctionArgs = $ZodType<unknown[], unknown[]>;
type $ZodFunctionIn = $ZodFunctionArgs;
type $ZodFunctionOut = $ZodType;
type $InferInnerFunctionType<Args extends $ZodFunctionIn, Returns extends $ZodFunctionOut> = (...args: $ZodFunctionIn extends Args ? never[] : output<Args>) => input<Returns>;
type $InferInnerFunctionTypeAsync<Args extends $ZodFunctionIn, Returns extends $ZodFunctionOut> = (...args: $ZodFunctionIn extends Args ? never[] : output<Args>) => util.MaybeAsync<input<Returns>>;
type $InferOuterFunctionType<Args extends $ZodFunctionIn, Returns extends $ZodFunctionOut> = (...args: $ZodFunctionIn extends Args ? never[] : input<Args>) => output<Returns>;
type $InferOuterFunctionTypeAsync<Args extends $ZodFunctionIn, Returns extends $ZodFunctionOut> = (...args: $ZodFunctionIn extends Args ? never[] : input<Args>) => Promise<output<Returns>>;
interface $ZodFunctionDef<In extends $ZodFunctionIn = $ZodFunctionIn, Out extends $ZodFunctionOut = $ZodFunctionOut> extends $ZodTypeDef {
	type: "function";
	input: In;
	output: Out;
}
interface $ZodFunctionInternals<Args extends $ZodFunctionIn, Returns extends $ZodFunctionOut> extends $ZodTypeInternals<$InferOuterFunctionType<Args, Returns>, $InferInnerFunctionType<Args, Returns>> {
	def: $ZodFunctionDef<Args, Returns>;
	isst: $ZodIssueInvalidType;
}
interface $ZodFunction<Args extends $ZodFunctionIn = $ZodFunctionIn, Returns extends $ZodFunctionOut = $ZodFunctionOut> extends $ZodType<any, any, $ZodFunctionInternals<Args, Returns>> {
	/** @deprecated */
	_def: $ZodFunctionDef<Args, Returns>;
	_input: $InferInnerFunctionType<Args, Returns>;
	_output: $InferOuterFunctionType<Args, Returns>;
	implement<F extends $InferInnerFunctionType<Args, Returns>>(func: F): (...args: Parameters<this["_output"]>) => ReturnType<F> extends ReturnType<this["_output"]> ? ReturnType<F> : ReturnType<this["_output"]>;
	implementAsync<F extends $InferInnerFunctionTypeAsync<Args, Returns>>(func: F): F extends $InferOuterFunctionTypeAsync<Args, Returns> ? F : $InferOuterFunctionTypeAsync<Args, Returns>;
	input<const Items extends util.TupleItems, const Rest extends $ZodFunctionOut = $ZodFunctionOut>(args: Items, rest?: Rest): $ZodFunction<$ZodTuple<Items, Rest>, Returns>;
	input<NewArgs extends $ZodFunctionIn>(args: NewArgs): $ZodFunction<NewArgs, Returns>;
	input(...args: any[]): $ZodFunction<any, Returns>;
	output<NewReturns extends $ZodType>(output: NewReturns): $ZodFunction<Args, NewReturns>;
}
interface $ZodFunctionParams<I extends $ZodFunctionIn, O extends $ZodType> {
	input?: I;
	output?: O;
}
declare const $ZodFunction: $constructor<$ZodFunction>;
interface $ZodPromiseDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "promise";
	innerType: T;
}
interface $ZodPromiseInternals<T extends SomeType = $ZodType> extends $ZodTypeInternals<Promise<output<T>>, util.MaybeAsync<input<T>>> {
	def: $ZodPromiseDef<T>;
	isst: never;
}
interface $ZodPromise<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodPromiseInternals<T>;
}
declare const $ZodPromise: $constructor<$ZodPromise>;
interface $ZodLazyDef<T extends SomeType = $ZodType> extends $ZodTypeDef {
	type: "lazy";
	getter: () => T;
}
interface $ZodLazyInternals<T extends SomeType = $ZodType> extends $ZodTypeInternals<output<T>, input<T>> {
	def: $ZodLazyDef<T>;
	isst: never;
	/** Auto-cached way to retrieve the inner schema */
	innerType: T;
	pattern: T["_zod"]["pattern"];
	propValues: T["_zod"]["propValues"];
	optin: T["_zod"]["optin"];
	optout: T["_zod"]["optout"];
}
interface $ZodLazy<T extends SomeType = $ZodType> extends $ZodType {
	_zod: $ZodLazyInternals<T>;
}
declare const $ZodLazy: $constructor<$ZodLazy>;
interface $ZodCustomDef<O = unknown> extends $ZodTypeDef, $ZodCheckDef {
	type: "custom";
	check: "custom";
	path?: PropertyKey[] | undefined;
	error?: $ZodErrorMap | undefined;
	params?: Record<string, any> | undefined;
	fn: (arg: O) => unknown;
}
interface $ZodCustomInternals<O = unknown, I = unknown> extends $ZodTypeInternals<O, I>, $ZodCheckInternals<O> {
	def: $ZodCustomDef;
	issc: $ZodIssue;
	isst: never;
	bag: util.LoosePartial<{
		Class: typeof util.Class;
	}>;
}
interface $ZodCustom<O = unknown, I = unknown> extends $ZodType {
	_zod: $ZodCustomInternals<O, I>;
}
declare const $ZodCustom: $constructor<$ZodCustom>;
type $ZodTypes = $ZodString | $ZodNumber | $ZodBigInt | $ZodBoolean | $ZodDate | $ZodSymbol | $ZodUndefined | $ZodNullable | $ZodNull | $ZodAny | $ZodUnknown | $ZodNever | $ZodVoid | $ZodArray | $ZodObject | $ZodUnion | $ZodIntersection | $ZodTuple | $ZodRecord | $ZodMap | $ZodSet | $ZodLiteral | $ZodEnum | $ZodFunction | $ZodPromise | $ZodLazy | $ZodOptional | $ZodDefault | $ZodPrefault | $ZodTemplateLiteral | $ZodCustom | $ZodTransform | $ZodNonOptional | $ZodReadonly | $ZodNaN | $ZodPipe | $ZodSuccess | $ZodCatch | $ZodFile;
type $ZodStringFormatTypes = $ZodGUID | $ZodUUID | $ZodEmail | $ZodURL | $ZodEmoji | $ZodNanoID | $ZodCUID | $ZodCUID2 | $ZodULID | $ZodXID | $ZodKSUID | $ZodISODateTime | $ZodISODate | $ZodISOTime | $ZodISODuration | $ZodIPv4 | $ZodIPv6 | $ZodMAC | $ZodCIDRv4 | $ZodCIDRv6 | $ZodBase64 | $ZodBase64URL | $ZodE164 | $ZodCreditCard | $ZodIBAN | $ZodJWT | $ZodCustomStringFormat<"hex"> | $ZodCustomStringFormat<util.HashFormat> | $ZodCustomStringFormat<"hostname"> | $ZodCustomStringFormat<"currency_code">;
interface $ZodCheckDef {
	check: string;
	error?: $ZodErrorMap<never> | undefined;
	/** If true, no later checks will be executed if this check fails. Default `false`. */
	abort?: boolean | undefined;
	/** If provided, the check runs only when this returns `true`. By default, it is skipped if prior parsing produced aborting issues. */
	when?: ((payload: schemas.ParsePayload) => boolean) | undefined;
}
interface $ZodCheckInternals<T> {
	def: $ZodCheckDef;
	/** The set of issues this check might throw. */
	issc?: $ZodIssueBase;
	check(payload: schemas.ParsePayload<T>): util.MaybeAsync<void>;
	onattach: ((schema: schemas.$ZodType) => void)[];
}
interface $ZodCheck<in T = never> {
	_zod: $ZodCheckInternals<T>;
}
declare const $ZodCheck: $constructor<$ZodCheck<any>>;
interface $ZodCheckLessThanDef extends $ZodCheckDef {
	check: "less_than";
	value: util.Numeric;
	inclusive: boolean;
}
interface $ZodCheckLessThanInternals<T extends util.Numeric = util.Numeric> extends $ZodCheckInternals<T> {
	def: $ZodCheckLessThanDef;
	issc: $ZodIssueTooBig<T>;
}
interface $ZodCheckLessThan<T extends util.Numeric = util.Numeric> extends $ZodCheck<T> {
	_zod: $ZodCheckLessThanInternals<T>;
}
declare const $ZodCheckLessThan: $constructor<$ZodCheckLessThan>;
interface $ZodCheckGreaterThanDef extends $ZodCheckDef {
	check: "greater_than";
	value: util.Numeric;
	inclusive: boolean;
}
interface $ZodCheckGreaterThanInternals<T extends util.Numeric = util.Numeric> extends $ZodCheckInternals<T> {
	def: $ZodCheckGreaterThanDef;
	issc: $ZodIssueTooSmall<T>;
}
interface $ZodCheckGreaterThan<T extends util.Numeric = util.Numeric> extends $ZodCheck<T> {
	_zod: $ZodCheckGreaterThanInternals<T>;
}
declare const $ZodCheckGreaterThan: $constructor<$ZodCheckGreaterThan>;
interface $ZodCheckMultipleOfDef<T extends number | bigint = number | bigint> extends $ZodCheckDef {
	check: "multiple_of";
	value: T;
}
interface $ZodCheckMultipleOfInternals<T extends number | bigint = number | bigint> extends $ZodCheckInternals<T> {
	def: $ZodCheckMultipleOfDef<T>;
	issc: $ZodIssueNotMultipleOf;
}
interface $ZodCheckMultipleOf<T extends number | bigint = number | bigint> extends $ZodCheck<T> {
	_zod: $ZodCheckMultipleOfInternals<T>;
}
declare const $ZodCheckMultipleOf: $constructor<$ZodCheckMultipleOf<number | bigint>>;
type $ZodNumberFormats = "int32" | "uint32" | "float32" | "float64" | "safeint";
interface $ZodCheckNumberFormatDef<Format extends $ZodNumberFormats = $ZodNumberFormats> extends $ZodCheckDef {
	check: "number_format";
	format: Format;
}
interface $ZodCheckNumberFormatInternals<Format extends $ZodNumberFormats = $ZodNumberFormats> extends $ZodCheckInternals<number> {
	def: $ZodCheckNumberFormatDef<Format>;
	issc: $ZodIssueInvalidType | $ZodIssueTooBig<"number"> | $ZodIssueTooSmall<"number">;
}
interface $ZodCheckNumberFormat<Format extends $ZodNumberFormats = $ZodNumberFormats> extends $ZodCheck<number> {
	_zod: $ZodCheckNumberFormatInternals<Format>;
}
declare const $ZodCheckNumberFormat: $constructor<$ZodCheckNumberFormat>;
type $ZodBigIntFormats = "int64" | "uint64";
interface $ZodCheckBigIntFormatDef<Format extends $ZodBigIntFormats = $ZodBigIntFormats> extends $ZodCheckDef {
	check: "bigint_format";
	format: Format;
}
interface $ZodCheckBigIntFormatInternals<Format extends $ZodBigIntFormats = $ZodBigIntFormats> extends $ZodCheckInternals<bigint> {
	def: $ZodCheckBigIntFormatDef<Format>;
	issc: $ZodIssueTooBig<"bigint"> | $ZodIssueTooSmall<"bigint">;
}
interface $ZodCheckBigIntFormat<Format extends $ZodBigIntFormats = $ZodBigIntFormats> extends $ZodCheck<bigint> {
	_zod: $ZodCheckBigIntFormatInternals<Format>;
}
declare const $ZodCheckBigIntFormat: $constructor<$ZodCheckBigIntFormat>;
interface $ZodCheckMaxSizeDef extends $ZodCheckDef {
	check: "max_size";
	maximum: number;
}
interface $ZodCheckMaxSizeInternals<T extends util.HasSize = util.HasSize> extends $ZodCheckInternals<T> {
	def: $ZodCheckMaxSizeDef;
	issc: $ZodIssueTooBig<T>;
}
interface $ZodCheckMaxSize<T extends util.HasSize = util.HasSize> extends $ZodCheck<T> {
	_zod: $ZodCheckMaxSizeInternals<T>;
}
declare const $ZodCheckMaxSize: $constructor<$ZodCheckMaxSize>;
interface $ZodCheckMinSizeDef extends $ZodCheckDef {
	check: "min_size";
	minimum: number;
}
interface $ZodCheckMinSizeInternals<T extends util.HasSize = util.HasSize> extends $ZodCheckInternals<T> {
	def: $ZodCheckMinSizeDef;
	issc: $ZodIssueTooSmall<T>;
}
interface $ZodCheckMinSize<T extends util.HasSize = util.HasSize> extends $ZodCheck<T> {
	_zod: $ZodCheckMinSizeInternals<T>;
}
declare const $ZodCheckMinSize: $constructor<$ZodCheckMinSize>;
interface $ZodCheckSizeEqualsDef extends $ZodCheckDef {
	check: "size_equals";
	size: number;
}
interface $ZodCheckSizeEqualsInternals<T extends util.HasSize = util.HasSize> extends $ZodCheckInternals<T> {
	def: $ZodCheckSizeEqualsDef;
	issc: $ZodIssueTooBig<T> | $ZodIssueTooSmall<T>;
}
interface $ZodCheckSizeEquals<T extends util.HasSize = util.HasSize> extends $ZodCheck<T> {
	_zod: $ZodCheckSizeEqualsInternals<T>;
}
declare const $ZodCheckSizeEquals: $constructor<$ZodCheckSizeEquals>;
interface $ZodCheckMaxLengthDef extends $ZodCheckDef {
	check: "max_length";
	maximum: number;
}
interface $ZodCheckMaxLengthInternals<T extends util.HasLength = util.HasLength> extends $ZodCheckInternals<T> {
	def: $ZodCheckMaxLengthDef;
	issc: $ZodIssueTooBig<T>;
}
interface $ZodCheckMaxLength<T extends util.HasLength = util.HasLength> extends $ZodCheck<T> {
	_zod: $ZodCheckMaxLengthInternals<T>;
}
declare const $ZodCheckMaxLength: $constructor<$ZodCheckMaxLength>;
interface $ZodCheckMinLengthDef extends $ZodCheckDef {
	check: "min_length";
	minimum: number;
}
interface $ZodCheckMinLengthInternals<T extends util.HasLength = util.HasLength> extends $ZodCheckInternals<T> {
	def: $ZodCheckMinLengthDef;
	issc: $ZodIssueTooSmall<T>;
}
interface $ZodCheckMinLength<T extends util.HasLength = util.HasLength> extends $ZodCheck<T> {
	_zod: $ZodCheckMinLengthInternals<T>;
}
declare const $ZodCheckMinLength: $constructor<$ZodCheckMinLength>;
interface $ZodCheckLengthEqualsDef extends $ZodCheckDef {
	check: "length_equals";
	length: number;
}
interface $ZodCheckLengthEqualsInternals<T extends util.HasLength = util.HasLength> extends $ZodCheckInternals<T> {
	def: $ZodCheckLengthEqualsDef;
	issc: $ZodIssueTooBig<T> | $ZodIssueTooSmall<T>;
}
interface $ZodCheckLengthEquals<T extends util.HasLength = util.HasLength> extends $ZodCheck<T> {
	_zod: $ZodCheckLengthEqualsInternals<T>;
}
declare const $ZodCheckLengthEquals: $constructor<$ZodCheckLengthEquals>;
type $ZodStringFormats = "email" | "url" | "emoji" | "uuid" | "guid" | "nanoid" | "cuid" | "cuid2" | "ulid" | "xid" | "ksuid" | "datetime" | "date" | "time" | "duration" | "ipv4" | "ipv6" | "cidrv4" | "cidrv6" | "base64" | "base64url" | "json_string" | "e164" | "credit_card" | "iban" | "lowercase" | "uppercase" | "regex" | "jwt" | "starts_with" | "ends_with" | "includes";
interface $ZodCheckStringFormatDef<Format extends string = string> extends $ZodCheckDef {
	check: "string_format";
	format: Format;
	pattern?: RegExp | undefined;
}
interface $ZodCheckStringFormatInternals extends $ZodCheckInternals<string> {
	def: $ZodCheckStringFormatDef;
	issc: $ZodIssueInvalidStringFormat;
}
interface $ZodCheckStringFormat extends $ZodCheck<string> {
	_zod: $ZodCheckStringFormatInternals;
}
declare const $ZodCheckStringFormat: $constructor<$ZodCheckStringFormat>;
interface $ZodCheckRegexDef extends $ZodCheckStringFormatDef {
	format: "regex";
	pattern: RegExp;
}
interface $ZodCheckRegexInternals extends $ZodCheckInternals<string> {
	def: $ZodCheckRegexDef;
	issc: $ZodIssueInvalidStringFormat;
}
interface $ZodCheckRegex extends $ZodCheck<string> {
	_zod: $ZodCheckRegexInternals;
}
declare const $ZodCheckRegex: $constructor<$ZodCheckRegex>;
interface $ZodCheckLowerCaseDef extends $ZodCheckStringFormatDef<"lowercase"> {
}
interface $ZodCheckLowerCaseInternals extends $ZodCheckInternals<string> {
	def: $ZodCheckLowerCaseDef;
	issc: $ZodIssueInvalidStringFormat;
}
interface $ZodCheckLowerCase extends $ZodCheck<string> {
	_zod: $ZodCheckLowerCaseInternals;
}
declare const $ZodCheckLowerCase: $constructor<$ZodCheckLowerCase>;
interface $ZodCheckUpperCaseDef extends $ZodCheckStringFormatDef<"uppercase"> {
}
interface $ZodCheckUpperCaseInternals extends $ZodCheckInternals<string> {
	def: $ZodCheckUpperCaseDef;
	issc: $ZodIssueInvalidStringFormat;
}
interface $ZodCheckUpperCase extends $ZodCheck<string> {
	_zod: $ZodCheckUpperCaseInternals;
}
declare const $ZodCheckUpperCase: $constructor<$ZodCheckUpperCase>;
interface $ZodCheckIncludesDef extends $ZodCheckStringFormatDef<"includes"> {
	includes: string;
	position?: number | undefined;
}
interface $ZodCheckIncludesInternals extends $ZodCheckInternals<string> {
	def: $ZodCheckIncludesDef;
	issc: $ZodIssueInvalidStringFormat;
}
interface $ZodCheckIncludes extends $ZodCheck<string> {
	_zod: $ZodCheckIncludesInternals;
}
declare const $ZodCheckIncludes: $constructor<$ZodCheckIncludes>;
interface $ZodCheckStartsWithDef extends $ZodCheckStringFormatDef<"starts_with"> {
	prefix: string;
}
interface $ZodCheckStartsWithInternals extends $ZodCheckInternals<string> {
	def: $ZodCheckStartsWithDef;
	issc: $ZodIssueInvalidStringFormat;
}
interface $ZodCheckStartsWith extends $ZodCheck<string> {
	_zod: $ZodCheckStartsWithInternals;
}
declare const $ZodCheckStartsWith: $constructor<$ZodCheckStartsWith>;
interface $ZodCheckEndsWithDef extends $ZodCheckStringFormatDef<"ends_with"> {
	suffix: string;
}
interface $ZodCheckEndsWithInternals extends $ZodCheckInternals<string> {
	def: $ZodCheckEndsWithDef;
	issc: $ZodIssueInvalidStringFormat;
}
interface $ZodCheckEndsWith extends $ZodCheckInternals<string> {
	_zod: $ZodCheckEndsWithInternals;
}
declare const $ZodCheckEndsWith: $constructor<$ZodCheckEndsWith>;
interface $ZodCheckPropertyDef extends $ZodCheckDef {
	check: "property";
	property: string;
	schema: schemas.$ZodType;
}
interface $ZodCheckPropertyInternals<T extends object = object> extends $ZodCheckInternals<T> {
	def: $ZodCheckPropertyDef;
	issc: $ZodIssue;
}
interface $ZodCheckProperty<T extends object = object> extends $ZodCheck<T> {
	_zod: $ZodCheckPropertyInternals<T>;
}
declare const $ZodCheckProperty: $constructor<$ZodCheckProperty>;
interface $ZodCheckPropertiesDef<Shape extends schemas.$ZodShape = schemas.$ZodShape> extends $ZodCheckDef {
	check: "properties";
	shape: Shape;
}
type $ZodCheckPropertiesInput<Shape extends schemas.$ZodShape = schemas.$ZodShape> = {
	-readonly [k in keyof Shape]: util.Widen<input<Shape[k]>>;
};
interface $ZodCheckPropertiesInternals<Shape extends schemas.$ZodShape = schemas.$ZodShape> extends $ZodCheckInternals<$ZodCheckPropertiesInput<Shape>> {
	def: $ZodCheckPropertiesDef<Shape>;
	issc: $ZodIssue;
}
interface $ZodCheckProperties<Shape extends schemas.$ZodShape = schemas.$ZodShape> extends $ZodCheck<$ZodCheckPropertiesInput<Shape>> {
	_zod: $ZodCheckPropertiesInternals<Shape>;
	[Symbol.iterator](): Iterator<this>;
}
declare const $ZodCheckProperties: $constructor<$ZodCheckProperties>;
interface $ZodCheckMimeTypeDef extends $ZodCheckDef {
	check: "mime_type";
	mime: util.MimeTypes[];
}
interface $ZodCheckMimeTypeInternals<T extends schemas.File = schemas.File> extends $ZodCheckInternals<T> {
	def: $ZodCheckMimeTypeDef;
	issc: $ZodIssueInvalidValue;
}
interface $ZodCheckMimeType<T extends schemas.File = schemas.File> extends $ZodCheck<T> {
	_zod: $ZodCheckMimeTypeInternals<T>;
}
declare const $ZodCheckMimeType: $constructor<$ZodCheckMimeType>;
interface $ZodCheckOverwriteDef<T = unknown> extends $ZodCheckDef {
	check: "overwrite";
	tx(value: T): T;
}
interface $ZodCheckOverwriteInternals<T = unknown> extends $ZodCheckInternals<T> {
	def: $ZodCheckOverwriteDef<T>;
	issc: never;
}
interface $ZodCheckOverwrite<T = unknown> extends $ZodCheck<T> {
	_zod: $ZodCheckOverwriteInternals<T>;
}
declare const $ZodCheckOverwrite: $constructor<$ZodCheckOverwrite>;
type $ZodChecks = $ZodCheckLessThan | $ZodCheckGreaterThan | $ZodCheckMultipleOf | $ZodCheckNumberFormat | $ZodCheckBigIntFormat | $ZodCheckMaxSize | $ZodCheckMinSize | $ZodCheckSizeEquals | $ZodCheckMaxLength | $ZodCheckMinLength | $ZodCheckLengthEquals | $ZodCheckStringFormat | $ZodCheckProperty | $ZodCheckMimeType | $ZodCheckOverwrite;
type $ZodStringFormatChecks = $ZodCheckRegex | $ZodCheckLowerCase | $ZodCheckUpperCase | $ZodCheckIncludes | $ZodCheckStartsWith | $ZodCheckEndsWith | schemas.$ZodStringFormatTypes;
interface $ZodIssueBase {
	readonly code?: string;
	readonly input?: unknown;
	readonly path: PropertyKey[];
	readonly message: string;
}
type $ZodInvalidTypeExpected = "string" | "number" | "int" | "boolean" | "bigint" | "symbol" | "undefined" | "null" | "never" | "void" | "date" | "array" | "object" | "tuple" | "record" | "map" | "set" | "file" | "nonoptional" | "nan" | "function" | (string & {});
interface $ZodIssueInvalidType<Input = unknown> extends $ZodIssueBase {
	readonly code: "invalid_type";
	readonly expected: $ZodInvalidTypeExpected;
	readonly input?: Input;
}
interface $ZodIssueTooBig<Input = unknown> extends $ZodIssueBase {
	readonly code: "too_big";
	readonly origin: "number" | "int" | "bigint" | "date" | "string" | "array" | "set" | "file" | (string & {});
	readonly maximum: number | bigint;
	readonly inclusive?: boolean;
	readonly exact?: boolean;
	readonly input?: Input;
}
interface $ZodIssueTooSmall<Input = unknown> extends $ZodIssueBase {
	readonly code: "too_small";
	readonly origin: "number" | "int" | "bigint" | "date" | "string" | "array" | "set" | "file" | (string & {});
	readonly minimum: number | bigint;
	/** True if the allowable range includes the minimum */
	readonly inclusive?: boolean;
	/** True if the allowed value is fixed (e.g.` z.length(5)`), not a range (`z.minLength(5)`) */
	readonly exact?: boolean;
	readonly input?: Input;
}
interface $ZodIssueInvalidStringFormat extends $ZodIssueBase {
	readonly code: "invalid_format";
	readonly format: $ZodStringFormats | (string & {});
	readonly pattern?: string;
	readonly input?: string;
}
interface $ZodIssueNotMultipleOf<Input extends number | bigint = number | bigint> extends $ZodIssueBase {
	readonly code: "not_multiple_of";
	readonly divisor: number;
	readonly input?: Input;
}
interface $ZodIssueUnrecognizedKeys extends $ZodIssueBase {
	readonly code: "unrecognized_keys";
	readonly keys: string[];
	readonly input?: Record<string, unknown>;
}
interface $ZodIssueInvalidUnionNoMatch extends $ZodIssueBase {
	readonly code: "invalid_union";
	readonly errors: $ZodIssue[][];
	readonly input?: unknown;
	readonly discriminator?: string | undefined;
	readonly options?: util.Primitive[];
	readonly inclusive?: true;
}
interface $ZodIssueInvalidUnionMultipleMatch extends $ZodIssueBase {
	readonly code: "invalid_union";
	readonly errors: [
	];
	readonly input?: unknown;
	readonly discriminator?: string | undefined;
	readonly inclusive: false;
	/** Indices of the options that matched */
	readonly matches: number[];
}
type $ZodIssueInvalidUnion = $ZodIssueInvalidUnionNoMatch | $ZodIssueInvalidUnionMultipleMatch;
interface $ZodIssueInvalidKey<Input = unknown> extends $ZodIssueBase {
	readonly code: "invalid_key";
	readonly origin: "map" | "record";
	readonly issues: $ZodIssue[];
	readonly input?: Input;
}
interface $ZodIssueInvalidElement<Input = unknown> extends $ZodIssueBase {
	readonly code: "invalid_element";
	readonly origin: "map" | "set";
	readonly key: unknown;
	readonly issues: $ZodIssue[];
	readonly input?: Input;
}
interface $ZodIssueInvalidValue<Input = unknown> extends $ZodIssueBase {
	readonly code: "invalid_value";
	readonly values: util.Primitive[];
	readonly input?: Input;
}
interface $ZodIssueCustom extends $ZodIssueBase {
	readonly code: "custom";
	readonly params?: Record<string, any> | undefined;
	readonly input?: unknown;
}
interface $ZodIssueStringCommonFormats extends $ZodIssueInvalidStringFormat {
	format: Exclude<$ZodStringFormats, "regex" | "jwt" | "starts_with" | "ends_with" | "includes">;
}
interface $ZodIssueStringInvalidRegex extends $ZodIssueInvalidStringFormat {
	format: "regex";
	pattern: string;
}
interface $ZodIssueStringInvalidJWT extends $ZodIssueInvalidStringFormat {
	format: "jwt";
	algorithm?: string;
}
interface $ZodIssueStringStartsWith extends $ZodIssueInvalidStringFormat {
	format: "starts_with";
	prefix: string;
}
interface $ZodIssueStringEndsWith extends $ZodIssueInvalidStringFormat {
	format: "ends_with";
	suffix: string;
}
interface $ZodIssueStringIncludes extends $ZodIssueInvalidStringFormat {
	format: "includes";
	includes: string;
}
type $ZodStringFormatIssues = $ZodIssueStringCommonFormats | $ZodIssueStringInvalidRegex | $ZodIssueStringInvalidJWT | $ZodIssueStringStartsWith | $ZodIssueStringEndsWith | $ZodIssueStringIncludes;
type $ZodIssue = $ZodIssueInvalidType | $ZodIssueTooBig | $ZodIssueTooSmall | $ZodIssueInvalidStringFormat | $ZodIssueNotMultipleOf | $ZodIssueUnrecognizedKeys | $ZodIssueInvalidUnion | $ZodIssueInvalidKey | $ZodIssueInvalidElement | $ZodIssueInvalidValue | $ZodIssueCustom;
type $ZodIssueCode = $ZodIssue["code"];
type $ZodInternalIssue<T extends $ZodIssueBase = $ZodIssue> = T extends any ? RawIssue<T> : never;
type RawIssue<T extends $ZodIssueBase> = T extends any ? util.Flatten<util.MakePartial<T, "message" | "path"> & {
	/** The input data */
	readonly input: unknown;
	/** The schema or check that originated this issue. */
	readonly inst?: $ZodType | $ZodCheck;
	/** The schema that owns the issue. Equal to `inst` when a schema originated the issue, and the schema the check was attached to when a check did. */
	readonly schema?: $ZodType | undefined;
	/** If `true`, Zod will continue executing checks/refinements after this issue. */
	readonly continue?: boolean | undefined;
} & Record<string, unknown>> : never;
type $ZodRawIssue<T extends $ZodIssueBase = $ZodIssue> = $ZodInternalIssue<T>;
interface $ZodErrorMap<T extends $ZodIssueBase = $ZodIssue> {
	(issue: $ZodRawIssue<T>): {
		message: string;
	} | string | undefined | null;
}
interface $ZodError<T = unknown> extends Error {
	type: T;
	issues: $ZodIssue[];
	_zod: {
		output: T;
		def: $ZodIssue[];
	};
	stack?: string;
	name: string;
}
declare const $ZodError: $constructor<$ZodError>;
interface $ZodRealError<T = any> extends $ZodError<T> {
}
declare const $ZodRealError$1: $constructor<$ZodRealError>;
type $ZodFlattenedError<T, U = string> = _FlattenedError<T, U>;
type _FlattenedError<T, U = string> = {
	formErrors: U[];
	fieldErrors: {
		[P in keyof T]?: U[];
	};
};
declare function flattenError<T>(error: $ZodError<T>): _FlattenedError<T>;
declare function flattenError<T, U>(error: $ZodError<T>, mapper?: (issue: $ZodIssue) => U): _FlattenedError<T, U>;
type _ZodFormattedError<T, U = string> = T extends [
	any,
	...any[]
] ? {
	[K in keyof T]?: $ZodFormattedError<T[K], U>;
} : T extends any[] ? {
	[k: number]: $ZodFormattedError<T[number], U>;
} : T extends object ? util.Flatten<{
	[K in keyof T]?: $ZodFormattedError<T[K], U>;
}> : any;
type $ZodFormattedError<T, U = string> = {
	_errors: U[];
} & util.Flatten<_ZodFormattedError<T, U>>;
declare function formatError<T>(error: $ZodError<T>): $ZodFormattedError<T>;
declare function formatError<T, U>(error: $ZodError<T>, mapper?: (issue: $ZodIssue) => U): $ZodFormattedError<T, U>;
type $ZodErrorTree<T, U = string> = T extends util.Primitive ? {
	errors: U[];
} : T extends [
	any,
	...any[]
] ? {
	errors: U[];
	items?: {
		[K in keyof T]?: $ZodErrorTree<T[K], U>;
	};
} : T extends any[] ? {
	errors: U[];
	items?: Array<$ZodErrorTree<T[number], U>>;
} : T extends object ? {
	errors: U[];
	properties?: {
		[K in keyof T]?: $ZodErrorTree<T[K], U>;
	};
} : {
	errors: U[];
};
declare function treeifyError<T>(error: $ZodError<T>): $ZodErrorTree<T>;
declare function treeifyError<T, U>(error: $ZodError<T>, mapper?: (issue: $ZodIssue) => U): $ZodErrorTree<T, U>;
/** Format a ZodError as a human-readable string in the following form.
 *
 * From
 *
 * ```ts
 * ZodError {
 *   issues: [
 *     {
 *       expected: 'string',
 *       code: 'invalid_type',
 *       path: [ 'username' ],
 *       message: 'Invalid input: expected string'
 *     },
 *     {
 *       expected: 'number',
 *       code: 'invalid_type',
 *       path: [ 'favoriteNumbers', 1 ],
 *       message: 'Invalid input: expected number'
 *     }
 *   ];
 * }
 * ```
 *
 * to
 *
 * ```
 * username
 *   ✖ Expected number, received string at "username
 * favoriteNumbers[0]
 *   ✖ Invalid input: expected number
 * ```
 */
declare function toDotPath(_path: readonly (string | number | symbol | StandardSchemaV1.PathSegment)[]): string;
declare function prettifyError(error: StandardSchemaV1.FailureResult): string;
type ZodTrait = {
	_zod: {
		def: any;
		[k: string]: any;
	};
};
interface $constructor<T extends ZodTrait, D = T["_zod"]["def"]> {
	new (def: D): T;
	init(inst: T, def: D): asserts inst is T;
}
interface $constructorParams {
	Parent?: typeof Class;
}
/** A special constant with type `never` */
declare const NEVER: never;
declare function $constructor<T extends ZodTrait, D = T["_zod"]["def"]>(name: string, initializer: (inst: T, def: D) => void, 
/** This trait's members, installed once on every prototype that composes it. They cannot be declared in the initializer above: that runs per instance, and the prototype is shared. */
proto?: ProtoOf<T>, params?: $constructorParams): $constructor<T, D>;
declare const $brand: unique symbol;
type $brand<T extends string | number | symbol = string | number | symbol> = {
	[$brand]: {
		[k in T]: true;
	};
};
type $ZodBranded<T extends schemas.SomeType, Brand extends string | number | symbol, Dir extends "in" | "out" | "inout" = "out"> = T & (Dir extends "inout" ? {
	_zod: {
		input: input<T> & $brand<Brand>;
		output: output<T> & $brand<Brand>;
	};
} : Dir extends "in" ? {
	_zod: {
		input: input<T> & $brand<Brand>;
	};
} : {
	_zod: {
		output: output<T> & $brand<Brand>;
	};
});
type $ZodNarrow<T extends schemas.SomeType, Out> = T & {
	_zod: {
		output: Out;
	};
};
declare class $ZodAsyncError extends Error {
	constructor();
}
declare class $ZodEncodeError extends Error {
	constructor(name: string);
}
type input<T> = T extends {
	_zod: {
		input: any;
	};
} ? T["_zod"]["input"] : unknown;
type output<T> = T extends {
	_zod: {
		output: any;
	};
} ? T["_zod"]["output"] : unknown;
interface $ZodConfig {
	/** Custom error map. Overrides `config().localeError`. */
	customError?: $ZodErrorMap | undefined;
	/** Localized error map. Lowest priority. */
	localeError?: $ZodErrorMap | undefined;
	/** Disable JIT schema compilation. Useful in environments that disallow `eval`. */
	jitless?: boolean | undefined;
	/** Enables parsing input that contains reference cycles. Read when a schema is constructed. */
	memoizer?: schemas.$ZodMemoizer | undefined;
	/**
	 * Internal: post-processor invoked on every freshly-constructed schema
	 * instance, after init and deferred fns run. Set by `import "zod/compile"`
	 * to install AOT compilation. Not part of the public API.
	 * @internal
	 */
	postProcessor?: ((inst: any) => void) | undefined;
}
declare const globalConfig: $ZodConfig;
declare function config(newConfig?: Partial<$ZodConfig>): $ZodConfig;
type $ZodErrorClass = {
	new (issues: $ZodIssue[]): $ZodError;
};
type $ParseParams = {
	callee?: util.AnyFunc;
	Err?: $ZodErrorClass | undefined;
};
type $Parse = <T extends schemas.$ZodType>(schema: T, value: unknown, _ctx?: schemas.ParseContext<$ZodIssue>, _params?: $ParseParams) => output<T>;
declare const _parse: (_Err: $ZodErrorClass) => $Parse;
declare const parse: $Parse;
type $ParseAsync = <T extends schemas.$ZodType>(schema: T, value: unknown, _ctx?: schemas.ParseContext<$ZodIssue>, _params?: $ParseParams) => Promise<output<T>>;
declare const _parseAsync: (_Err: $ZodErrorClass) => $ParseAsync;
declare const parseAsync: $ParseAsync;
type $SafeParse = <T extends schemas.$ZodType>(schema: T, value: unknown, _ctx?: schemas.ParseContext<$ZodIssue>) => util.SafeParseResult<output<T>>;
declare const _safeParse: (_Err: $ZodErrorClass) => $SafeParse;
declare const safeParse: $SafeParse;
type $SafeParseAsync = <T extends schemas.$ZodType>(schema: T, value: unknown, _ctx?: schemas.ParseContext<$ZodIssue>) => Promise<util.SafeParseResult<output<T>>>;
declare const _safeParseAsync: (_Err: $ZodErrorClass) => $SafeParseAsync;
declare const safeParseAsync: $SafeParseAsync;
type $Validate = <T extends schemas.$ZodType>(schema: T, value: unknown, _ctx?: schemas.ParseContext<$ZodIssue>) => value is input<T>;
declare const validate: $Validate;
type $ValidateAsync = <T extends schemas.$ZodType>(schema: T, value: unknown, _ctx?: schemas.ParseContext<$ZodIssue>) => Promise<boolean>;
declare const validateAsync: $ValidateAsync;
type $Encode = <T extends schemas.$ZodType>(schema: T, value: output<T>, _ctx?: schemas.ParseContext<$ZodIssue>, _params?: $ParseParams) => input<T>;
declare const _encode: (_Err: $ZodErrorClass) => $Encode;
declare const encode: $Encode;
type $Decode = <T extends schemas.$ZodType>(schema: T, value: input<T>, _ctx?: schemas.ParseContext<$ZodIssue>, _params?: $ParseParams) => output<T>;
declare const _decode: (_Err: $ZodErrorClass) => $Decode;
declare const decode: $Decode;
type $EncodeAsync = <T extends schemas.$ZodType>(schema: T, value: output<T>, _ctx?: schemas.ParseContext<$ZodIssue>, _params?: $ParseParams) => Promise<input<T>>;
declare const _encodeAsync: (_Err: $ZodErrorClass) => $EncodeAsync;
declare const encodeAsync: $EncodeAsync;
type $DecodeAsync = <T extends schemas.$ZodType>(schema: T, value: input<T>, _ctx?: schemas.ParseContext<$ZodIssue>, _params?: $ParseParams) => Promise<output<T>>;
declare const _decodeAsync: (_Err: $ZodErrorClass) => $DecodeAsync;
declare const decodeAsync: $DecodeAsync;
type $SafeEncode = <T extends schemas.$ZodType>(schema: T, value: output<T>, _ctx?: schemas.ParseContext<$ZodIssue>) => util.SafeParseResult<input<T>>;
declare const _safeEncode: (_Err: $ZodErrorClass) => $SafeEncode;
declare const safeEncode: $SafeEncode;
type $SafeDecode = <T extends schemas.$ZodType>(schema: T, value: input<T>, _ctx?: schemas.ParseContext<$ZodIssue>) => util.SafeParseResult<output<T>>;
declare const _safeDecode: (_Err: $ZodErrorClass) => $SafeDecode;
declare const safeDecode: $SafeDecode;
type $SafeEncodeAsync = <T extends schemas.$ZodType>(schema: T, value: output<T>, _ctx?: schemas.ParseContext<$ZodIssue>) => Promise<util.SafeParseResult<input<T>>>;
declare const _safeEncodeAsync: (_Err: $ZodErrorClass) => $SafeEncodeAsync;
declare const safeEncodeAsync: $SafeEncodeAsync;
type $SafeDecodeAsync = <T extends schemas.$ZodType>(schema: T, value: input<T>, _ctx?: schemas.ParseContext<$ZodIssue>) => Promise<util.SafeParseResult<output<T>>>;
declare const _safeDecodeAsync: (_Err: $ZodErrorClass) => $SafeDecodeAsync;
declare const safeDecodeAsync: $SafeDecodeAsync;
declare class $ZodCyclicError extends Error {
	constructor();
}
/**
 * Whether one parse can re-enter this schema, i.e. its subtree contains a cycle.
 * Exported for `z.compile`, which refuses to compile such a schema: cycle
 * breaking is driven from here off state keyed on the parse context, and a
 * generated fast path has no context to key on.
 */
declare function isRecursiveSchema(inst: $ZodType): boolean;
/** The memoizer that gives containers cycle support. `zod` installs it by default; `zod/mini` opts in with `config({ memoizer: memoizer() })`. */
declare function memoizer(): $ZodMemoizer;
/** Whether this value is a node a back-edge resolved to before it finished. */
declare function isBackEdge(ctx: object, value: unknown): boolean;
/**
 * @deprecated CUID v1 is deprecated by its authors due to information leakage
 * (timestamps embedded in the id). Use {@link cuid2} instead.
 * See https://github.com/paralleldrive/cuid.
 */
declare const cuid: RegExp;
declare const cuid2: RegExp;
declare const ulid: RegExp;
declare const xid: RegExp;
declare const ksuid: RegExp;
declare const nanoid: RegExp;
declare function nanoidOfLength(length: number): RegExp;
/** ISO 8601-1 duration regex. Does not support the 8601-2 extensions like negative durations or fractional/negative components. */
declare const duration: RegExp;
/** Implements ISO 8601-2 extensions like explicit +- prefixes, mixing weeks with other units, and fractional/negative components. */
declare const extendedDuration: RegExp;
/** A regex for any UUID-like identifier: 8-4-4-4-12 hex pattern */
declare const guid: RegExp;
/** Returns a regex for validating an RFC 9562/4122 UUID.
 *
 * @param version Optionally specify a version 1-8. If no version is specified, all versions are supported. */
declare const uuid: (version?: number | undefined) => RegExp;
declare const uuid4: RegExp;
declare const uuid6: RegExp;
declare const uuid7: RegExp;
/** Practical email validation */
declare const email: RegExp;
/** Equivalent to the HTML5 input[type=email] validation implemented by browsers. Source: https://developer.mozilla.org/en-US/docs/Web/HTML/Element/input/email */
declare const html5Email: RegExp;
/** The classic emailregex.com regex for RFC 5322-compliant emails */
declare const rfc5322Email: RegExp;
/** A loose regex that allows Unicode characters, enforces length limits, and that's about it. */
declare const unicodeEmail: RegExp;
declare const idnEmail: RegExp;
declare const browserEmail: RegExp;
declare function emoji(): RegExp;
declare const ipv4: RegExp;
declare const ipv6: RegExp;
declare const mac: (delimiter?: string) => RegExp;
declare const cidrv4: RegExp;
declare const cidrv6: RegExp;
declare const base64: RegExp;
declare const base64url: RegExp;
declare const hostname: RegExp;
declare const domain: RegExp;
declare const httpProtocol: RegExp;
declare const e164: RegExp;
declare const creditCard: RegExp;
declare const currencyCode: RegExp;
declare const iban: RegExp;
declare const date: RegExp;
declare function time(args: {
	precision?: number | null;
}): RegExp;
declare function datetime(args: {
	precision?: number | null;
	offset?: boolean;
	local?: boolean;
}): RegExp;
declare const anyString: RegExp;
declare const string: (params?: {
	minimum?: number | undefined;
	maximum?: number | undefined;
}) => RegExp;
declare const bigint: RegExp;
declare const integer: RegExp;
declare const number: RegExp;
declare const boolean: RegExp;
declare const _null: RegExp;
declare const _undefined: RegExp;
declare const lowercase: RegExp;
declare const uppercase: RegExp;
declare const hex: RegExp;
declare const md5_hex: RegExp;
declare const md5_base64: RegExp;
declare const md5_base64url: RegExp;
declare const sha1_hex: RegExp;
declare const sha1_base64: RegExp;
declare const sha1_base64url: RegExp;
declare const sha256_hex: RegExp;
declare const sha256_base64: RegExp;
declare const sha256_base64url: RegExp;
declare const sha384_hex: RegExp;
declare const sha384_base64: RegExp;
declare const sha384_base64url: RegExp;
declare const sha512_hex: RegExp;
declare const sha512_base64: RegExp;
declare const sha512_base64url: RegExp;
declare function _default(): {
	localeError: $ZodErrorMap;
};
declare function _default$1(): {
	localeError: $ZodErrorMap;
};
declare function _default$2(): {
	localeError: $ZodErrorMap;
};
declare function _default$3(): {
	localeError: $ZodErrorMap;
};
declare function _default$4(): {
	localeError: $ZodErrorMap;
};
declare function _default$5(): {
	localeError: $ZodErrorMap;
};
declare function _default$6(): {
	localeError: $ZodErrorMap;
};
declare function _default$7(): {
	localeError: $ZodErrorMap;
};
declare function _default$8(): {
	localeError: $ZodErrorMap;
};
declare function _default$9(): {
	localeError: $ZodErrorMap;
};
declare function _default$10(): {
	localeError: $ZodErrorMap;
};
declare function _default$11(): {
	localeError: $ZodErrorMap;
};
declare function _default$12(): {
	localeError: $ZodErrorMap;
};
declare function _default$13(): {
	localeError: $ZodErrorMap;
};
declare function _default$14(): {
	localeError: $ZodErrorMap;
};
declare function _default$15(): {
	localeError: $ZodErrorMap;
};
declare function _default$16(): {
	localeError: $ZodErrorMap;
};
declare function _default$17(): {
	localeError: $ZodErrorMap;
};
declare function _default$18(): {
	localeError: $ZodErrorMap;
};
declare function _default$19(): {
	localeError: $ZodErrorMap;
};
declare function _default$20(): {
	localeError: $ZodErrorMap;
};
declare function _default$21(): {
	localeError: $ZodErrorMap;
};
declare function _default$22(): {
	localeError: $ZodErrorMap;
};
declare function _default$23(): {
	localeError: $ZodErrorMap;
};
declare function _default$24(): {
	localeError: $ZodErrorMap;
};
declare function _default$25(): {
	localeError: $ZodErrorMap;
};
declare function _default$26(): {
	localeError: $ZodErrorMap;
};
declare function _default$27(): {
	localeError: $ZodErrorMap;
};
declare function _default$28(): {
	localeError: $ZodErrorMap;
};
declare function _default$29(): {
	localeError: $ZodErrorMap;
};
declare function _default$30(): {
	localeError: $ZodErrorMap;
};
declare function _default$31(): {
	localeError: $ZodErrorMap;
};
declare function _default$32(): {
	localeError: $ZodErrorMap;
};
declare function _default$33(): {
	localeError: $ZodErrorMap;
};
declare function _default$34(): {
	localeError: $ZodErrorMap;
};
declare function _default$35(): {
	localeError: $ZodErrorMap;
};
declare function _default$36(): {
	localeError: $ZodErrorMap;
};
declare function _default$37(): {
	localeError: $ZodErrorMap;
};
declare function _default$38(): {
	localeError: $ZodErrorMap;
};
declare function _default$39(): {
	localeError: $ZodErrorMap;
};
declare function _default$40(): {
	localeError: $ZodErrorMap;
};
declare function _default$41(): {
	localeError: $ZodErrorMap;
};
declare function _default$42(): {
	localeError: $ZodErrorMap;
};
declare function _default$43(): {
	localeError: $ZodErrorMap;
};
declare function _default$44(): {
	localeError: $ZodErrorMap;
};
declare function _default$45(): {
	localeError: $ZodErrorMap;
};
declare function _default$46(): {
	localeError: $ZodErrorMap;
};
declare function _default$47(): {
	localeError: $ZodErrorMap;
};
declare function _default$48(): {
	localeError: $ZodErrorMap;
};
declare function _default$49(): {
	localeError: $ZodErrorMap;
};
declare function _default$50(): {
	localeError: $ZodErrorMap;
};
declare function _default$51(): {
	localeError: $ZodErrorMap;
};
declare function _default$52(): {
	localeError: $ZodErrorMap;
};
declare function _default$53(): {
	localeError: $ZodErrorMap;
};
declare function _default$54(): {
	localeError: $ZodErrorMap;
};
declare function _default$55(): {
	localeError: $ZodErrorMap;
};
declare function _default$56(): {
	localeError: $ZodErrorMap;
};
declare function _default$57(): {
	localeError: $ZodErrorMap;
};
declare function _default$58(): {
	localeError: $ZodErrorMap;
};
declare function _default$59(): {
	localeError: $ZodErrorMap;
};
declare function _default$60(): {
	localeError: $ZodErrorMap;
};
declare function _default$61(): {
	localeError: $ZodErrorMap;
};
declare function _default$62(): {
	localeError: $ZodErrorMap;
};
type ModeWriter = (doc: Doc, modes: {
	execution: "sync" | "async";
}) => void;
declare class Doc {
	args: string[];
	/** Bindings the compiled function closes over, by name. */
	closed: Record<string, unknown>;
	content: string[];
	indent: number;
	constructor(args?: string[], closed?: Record<string, unknown>);
	indented(fn: (doc: Doc) => void): void;
	write(fn: ModeWriter): void;
	write(line: string): void;
	compile(): any;
}
/** @internal Sentinel the compiled fast path returns when validation fails. */
declare const INVALID: unique symbol;
/** @internal */
type INVALID = typeof INVALID;
interface CompileFnOptions {
	debug?: boolean | undefined;
	/** Emit a validator instead of a parser: skip building the output value where nothing reads it. */
	assertOnly?: boolean | undefined;
}
type CompiledFn<T> = ((input: unknown) => T | INVALID) & {
	code?: string | undefined;
	/** False when this function's INVALID does not strictly mean "the runtime would reject". */
	definite?: boolean | undefined;
};
/** Raised when the schema contains async refinements or transforms. Surfaces only under `compile(schema, { strict: true })`. */
declare class ZodCompileAsyncError extends Error {
	constructor(message?: string);
}
/**
 * Raised when the schema contains a feature whose semantics the fast path
 * can't fully model. Both the shim in `zod/compile` and the default
 * `compile()` fall back to the runtime parser for that schema; only
 * `compile(schema, { strict: true })` lets it surface.
 */
declare class ZodCompileUnsupportedError extends Error {
	/** Whether a container may absorb this refusal by running the child through the runtime (see `compileChild`). False when running only that node on the runtime is not equivalent to running the whole parse there — a runtime island gets no parse context, so a node that *consumes* issues rather than propagating them would finalize them against the wrong error map and still succeed. */
	readonly islandable: boolean;
	constructor(feature: string, islandable?: boolean);
}
interface CompileOptions {
	/** Throw the refusal instead of returning the schema uncompiled. */
	strict?: boolean | undefined;
}
/**
 * AOT-compile a Zod schema. Returns a clone whose `_zod.run` calls a generated
 * fast path first and falls back to the original runtime parser on failure.
 *
 * - Forward direction only. Backward (encode), async, and `skipChecks` paths
 *   bypass the fast path and use the runtime directly.
 * - Never throws. A schema the fast path can't model is returned unchanged and
 *   keeps using the runtime parser. Pass `{ strict: true }` to get the refusal
 *   as a thrown `ZodCompileUnsupportedError` / `ZodCompileAsyncError` instead.
 * - The original schema is unchanged. The clone shares children by reference.
 */
declare function compile<T extends SomeType>(schema: T, options?: CompileOptions): T;
/**
 * Install an already-generated parser as a schema's fast path. Returns a clone; the original is
 * unchanged.
 *
 * The parser takes the input and returns the parsed value, or `INVALID` to hand the parse to the
 * runtime. It must be synchronous and forward-direction, and it must build fresh output rather than
 * return its input — Zod cannot check either, and a wrong *success* is returned to the caller as-is.
 *
 * `compile()` is the ordinary entry point. This is for a build-time or native compiler that produces
 * a parser where `new Function` is unavailable.
 */
declare function withParser<T extends SomeType>(schema: T, parser: (input: unknown) => output<T> | INVALID): T;
/**
 * @internal Generate the standalone compiled function: a parser by default, a validator under
 * `assertOnly`. Returns the parsed value, `true` where nothing reads the output, or `INVALID`. Consumers use `compile()`.
 */
declare function compileFn<T extends SomeType>(schema: T, options?: CompileFnOptions): CompiledFn<output<T>>;
type Params<T extends schemas.$ZodType | $ZodCheck, IssueTypes extends $ZodIssueBase, OmitKeys extends keyof T["_zod"]["def"] = never> = util.Flatten<Partial<util.EmptyToNever<Omit<T["_zod"]["def"], OmitKeys> & ([
	IssueTypes
] extends [
	never
] ? {} : {
	error?: string | $ZodErrorMap<IssueTypes> | undefined;
	/** @deprecated This parameter is deprecated. Use `error` instead. */
	message?: string | undefined;
})>>>;
type TypeParams<T extends schemas.$ZodType = schemas.$ZodType & {
	_isst: never;
}, AlsoOmit extends Exclude<keyof T["_zod"]["def"], "type" | "checks" | "error"> = never> = Params<T, NonNullable<T["_zod"]["isst"]>, "type" | "checks" | "error" | AlsoOmit>;
type CheckParams<T extends $ZodCheck = $ZodCheck, // & { _issc: never },
AlsoOmit extends Exclude<keyof T["_zod"]["def"], "check" | "error"> = never> = Params<T, NonNullable<T["_zod"]["issc"]>, "check" | "error" | AlsoOmit>;
type StringFormatParams<T extends schemas.$ZodStringFormat = schemas.$ZodStringFormat, AlsoOmit extends Exclude<keyof T["_zod"]["def"], "type" | "coerce" | "checks" | "error" | "check" | "format"> = never> = Params<T, NonNullable<T["_zod"]["isst"] | T["_zod"]["issc"]>, "type" | "coerce" | "checks" | "error" | "check" | "format" | AlsoOmit>;
type CheckStringFormatParams<T extends schemas.$ZodStringFormat = schemas.$ZodStringFormat, AlsoOmit extends Exclude<keyof T["_zod"]["def"], "type" | "coerce" | "checks" | "error" | "check" | "format"> = never> = Params<T, NonNullable<T["_zod"]["issc"]>, "type" | "coerce" | "checks" | "error" | "check" | "format" | AlsoOmit>;
type CheckTypeParams<T extends schemas.$ZodType & $ZodCheck = schemas.$ZodType & $ZodCheck, AlsoOmit extends Exclude<keyof T["_zod"]["def"], "type" | "checks" | "error" | "check"> = never> = Params<T, NonNullable<T["_zod"]["isst"] | T["_zod"]["issc"]>, "type" | "checks" | "error" | "check" | AlsoOmit>;
type $ZodStringParams = TypeParams<schemas.$ZodString<string>, "coerce"> & {
	checks?: readonly $ZodCheck<string>[];
};
declare function _string<T extends schemas.$ZodString>(Class: util.SchemaClass<T>, params?: string | $ZodStringParams): T;
declare function _coercedString<T extends schemas.$ZodString>(Class: util.SchemaClass<T>, params?: string | $ZodStringParams): T;
type $ZodStringFormatParams = CheckTypeParams<schemas.$ZodStringFormat, "format" | "coerce" | "when" | "pattern">;
type $ZodCheckStringFormatParams = CheckParams<$ZodCheckStringFormat, "format">;
type $ZodEmailParams = StringFormatParams<schemas.$ZodEmail, "when">;
type $ZodCheckEmailParams = CheckStringFormatParams<schemas.$ZodEmail, "when">;
declare function _email<T extends schemas.$ZodEmail>(Class: util.SchemaClass<T>, params?: string | $ZodEmailParams | $ZodCheckEmailParams): T;
type $ZodGUIDParams = StringFormatParams<schemas.$ZodGUID, "pattern" | "when">;
type $ZodCheckGUIDParams = CheckStringFormatParams<schemas.$ZodGUID, "pattern" | "when">;
declare function _guid<T extends schemas.$ZodGUID>(Class: util.SchemaClass<T>, params?: string | $ZodGUIDParams | $ZodCheckGUIDParams): T;
type $ZodUUIDParams = StringFormatParams<schemas.$ZodUUID, "pattern" | "when">;
type $ZodCheckUUIDParams = CheckStringFormatParams<schemas.$ZodUUID, "pattern" | "when">;
declare function _uuid<T extends schemas.$ZodUUID>(Class: util.SchemaClass<T>, params?: string | $ZodUUIDParams | $ZodCheckUUIDParams): T;
type $ZodUUIDv4Params = StringFormatParams<schemas.$ZodUUID, "pattern" | "when">;
type $ZodCheckUUIDv4Params = CheckStringFormatParams<schemas.$ZodUUID, "pattern" | "when">;
declare function _uuidv4<T extends schemas.$ZodUUID>(Class: util.SchemaClass<T>, params?: string | $ZodUUIDv4Params | $ZodCheckUUIDv4Params): T;
type $ZodUUIDv6Params = StringFormatParams<schemas.$ZodUUID, "pattern" | "when">;
type $ZodCheckUUIDv6Params = CheckStringFormatParams<schemas.$ZodUUID, "pattern" | "when">;
declare function _uuidv6<T extends schemas.$ZodUUID>(Class: util.SchemaClass<T>, params?: string | $ZodUUIDv6Params | $ZodCheckUUIDv6Params): T;
type $ZodUUIDv7Params = StringFormatParams<schemas.$ZodUUID, "pattern" | "when">;
type $ZodCheckUUIDv7Params = CheckStringFormatParams<schemas.$ZodUUID, "pattern" | "when">;
declare function _uuidv7<T extends schemas.$ZodUUID>(Class: util.SchemaClass<T>, params?: string | $ZodUUIDv7Params | $ZodCheckUUIDv7Params): T;
type $ZodURLParams = StringFormatParams<schemas.$ZodURL, "when">;
type $ZodCheckURLParams = CheckStringFormatParams<schemas.$ZodURL, "when">;
declare function _url<T extends schemas.$ZodURL>(Class: util.SchemaClass<T>, params?: string | $ZodURLParams | $ZodCheckURLParams): T;
type $ZodEmojiParams = StringFormatParams<schemas.$ZodEmoji, "when">;
type $ZodCheckEmojiParams = CheckStringFormatParams<schemas.$ZodEmoji, "when">;
declare function _emoji<T extends schemas.$ZodEmoji>(Class: util.SchemaClass<T>, params?: string | $ZodEmojiParams | $ZodCheckEmojiParams): T;
type $ZodNanoIDParams = StringFormatParams<schemas.$ZodNanoID, "when" | "pattern">;
type $ZodCheckNanoIDParams = CheckStringFormatParams<schemas.$ZodNanoID, "when" | "pattern">;
declare function _nanoid<T extends schemas.$ZodNanoID>(Class: util.SchemaClass<T>, params?: string | $ZodNanoIDParams | $ZodCheckNanoIDParams): T;
/**
 * @deprecated CUID v1 is deprecated by its authors due to information leakage
 * (timestamps embedded in the id). Use {@link _cuid2} instead.
 * See https://github.com/paralleldrive/cuid.
 */
type $ZodCUIDParams = StringFormatParams<schemas.$ZodCUID, "when">;
/**
 * @deprecated CUID v1 is deprecated by its authors due to information leakage
 * (timestamps embedded in the id). Use {@link _cuid2} instead.
 * See https://github.com/paralleldrive/cuid.
 */
type $ZodCheckCUIDParams = CheckStringFormatParams<schemas.$ZodCUID, "when">;
/**
 * @deprecated CUID v1 is deprecated by its authors due to information leakage
 * (timestamps embedded in the id). Use {@link _cuid2} instead.
 * See https://github.com/paralleldrive/cuid.
 */
declare function _cuid<T extends schemas.$ZodCUID>(Class: util.SchemaClass<T>, params?: string | $ZodCUIDParams | $ZodCheckCUIDParams): T;
type $ZodCUID2Params = StringFormatParams<schemas.$ZodCUID2, "when">;
type $ZodCheckCUID2Params = CheckStringFormatParams<schemas.$ZodCUID2, "when">;
declare function _cuid2<T extends schemas.$ZodCUID2>(Class: util.SchemaClass<T>, params?: string | $ZodCUID2Params | $ZodCheckCUID2Params): T;
type $ZodULIDParams = StringFormatParams<schemas.$ZodULID, "when">;
type $ZodCheckULIDParams = CheckStringFormatParams<schemas.$ZodULID, "when">;
declare function _ulid<T extends schemas.$ZodULID>(Class: util.SchemaClass<T>, params?: string | $ZodULIDParams | $ZodCheckULIDParams): T;
type $ZodXIDParams = StringFormatParams<schemas.$ZodXID, "when">;
type $ZodCheckXIDParams = CheckStringFormatParams<schemas.$ZodXID, "when">;
declare function _xid<T extends schemas.$ZodXID>(Class: util.SchemaClass<T>, params?: string | $ZodXIDParams | $ZodCheckXIDParams): T;
type $ZodKSUIDParams = StringFormatParams<schemas.$ZodKSUID, "when">;
type $ZodCheckKSUIDParams = CheckStringFormatParams<schemas.$ZodKSUID, "when">;
declare function _ksuid<T extends schemas.$ZodKSUID>(Class: util.SchemaClass<T>, params?: string | $ZodKSUIDParams | $ZodCheckKSUIDParams): T;
type $ZodIPv4Params = StringFormatParams<schemas.$ZodIPv4, "pattern" | "when" | "version">;
type $ZodCheckIPv4Params = CheckStringFormatParams<schemas.$ZodIPv4, "pattern" | "when" | "version">;
declare function _ipv4<T extends schemas.$ZodIPv4>(Class: util.SchemaClass<T>, params?: string | $ZodIPv4Params | $ZodCheckIPv4Params): T;
type $ZodIPv6Params = StringFormatParams<schemas.$ZodIPv6, "pattern" | "when" | "version">;
type $ZodCheckIPv6Params = CheckStringFormatParams<schemas.$ZodIPv6, "pattern" | "when" | "version">;
declare function _ipv6<T extends schemas.$ZodIPv6>(Class: util.SchemaClass<T>, params?: string | $ZodIPv6Params | $ZodCheckIPv6Params): T;
type $ZodMACParams = StringFormatParams<schemas.$ZodMAC, "pattern" | "when">;
type $ZodCheckMACParams = CheckStringFormatParams<schemas.$ZodMAC, "pattern" | "when">;
declare function _mac<T extends schemas.$ZodMAC>(Class: util.SchemaClass<T>, params?: string | $ZodMACParams | $ZodCheckMACParams): T;
type $ZodCIDRv4Params = StringFormatParams<schemas.$ZodCIDRv4, "pattern" | "when">;
type $ZodCheckCIDRv4Params = CheckStringFormatParams<schemas.$ZodCIDRv4, "pattern" | "when">;
declare function _cidrv4<T extends schemas.$ZodCIDRv4>(Class: util.SchemaClass<T>, params?: string | $ZodCIDRv4Params | $ZodCheckCIDRv4Params): T;
type $ZodCIDRv6Params = StringFormatParams<schemas.$ZodCIDRv6, "pattern" | "when">;
type $ZodCheckCIDRv6Params = CheckStringFormatParams<schemas.$ZodCIDRv6, "pattern" | "when">;
declare function _cidrv6<T extends schemas.$ZodCIDRv6>(Class: util.SchemaClass<T>, params?: string | $ZodCIDRv6Params | $ZodCheckCIDRv6Params): T;
type $ZodBase64Params = StringFormatParams<schemas.$ZodBase64, "pattern" | "when">;
type $ZodCheckBase64Params = CheckStringFormatParams<schemas.$ZodBase64, "pattern" | "when">;
declare function _base64<T extends schemas.$ZodBase64>(Class: util.SchemaClass<T>, params?: string | $ZodBase64Params | $ZodCheckBase64Params): T;
type $ZodBase64URLParams = StringFormatParams<schemas.$ZodBase64URL, "pattern" | "when">;
type $ZodCheckBase64URLParams = CheckStringFormatParams<schemas.$ZodBase64URL, "pattern" | "when">;
declare function _base64url<T extends schemas.$ZodBase64URL>(Class: util.SchemaClass<T>, params?: string | $ZodBase64URLParams | $ZodCheckBase64URLParams): T;
type $ZodE164Params = StringFormatParams<schemas.$ZodE164, "when">;
type $ZodCheckE164Params = CheckStringFormatParams<schemas.$ZodE164, "when">;
declare function _e164<T extends schemas.$ZodE164>(Class: util.SchemaClass<T>, params?: string | $ZodE164Params | $ZodCheckE164Params): T;
type $ZodCreditCardParams = StringFormatParams<schemas.$ZodCreditCard, "pattern" | "when">;
type $ZodCheckCreditCardParams = CheckStringFormatParams<schemas.$ZodCreditCard, "pattern" | "when">;
declare function _creditCard<T extends schemas.$ZodCreditCard>(Class: util.SchemaClass<T>, params?: string | $ZodCreditCardParams | $ZodCheckCreditCardParams): T;
type $ZodIBANParams = StringFormatParams<schemas.$ZodIBAN, "pattern" | "when">;
type $ZodCheckIBANParams = CheckStringFormatParams<schemas.$ZodIBAN, "pattern" | "when">;
declare function _iban<T extends schemas.$ZodIBAN>(Class: util.SchemaClass<T>, params?: string | $ZodIBANParams | $ZodCheckIBANParams): T;
type $ZodJWTParams = StringFormatParams<schemas.$ZodJWT, "pattern" | "when">;
type $ZodCheckJWTParams = CheckStringFormatParams<schemas.$ZodJWT, "pattern" | "when">;
declare function _jwt<T extends schemas.$ZodJWT>(Class: util.SchemaClass<T>, params?: string | $ZodJWTParams | $ZodCheckJWTParams): T;
declare const TimePrecision: {
	readonly Any: null;
	readonly Minute: -1;
	readonly Second: 0;
	readonly Millisecond: 3;
	readonly Microsecond: 6;
};
type $ZodISODateTimeParams = StringFormatParams<schemas.$ZodISODateTime, "pattern" | "when">;
type $ZodCheckISODateTimeParams = CheckStringFormatParams<schemas.$ZodISODateTime, "pattern" | "when">;
declare function _isoDateTime<T extends schemas.$ZodISODateTime>(Class: util.SchemaClass<T>, params?: string | $ZodISODateTimeParams | $ZodCheckISODateTimeParams): T;
type $ZodISODateParams = StringFormatParams<schemas.$ZodISODate, "pattern" | "when">;
type $ZodCheckISODateParams = CheckStringFormatParams<schemas.$ZodISODate, "pattern" | "when">;
declare function _isoDate<T extends schemas.$ZodISODate>(Class: util.SchemaClass<T>, params?: string | $ZodISODateParams | $ZodCheckISODateParams): T;
type $ZodISOTimeParams = StringFormatParams<schemas.$ZodISOTime, "pattern" | "when">;
type $ZodCheckISOTimeParams = CheckStringFormatParams<schemas.$ZodISOTime, "pattern" | "when">;
declare function _isoTime<T extends schemas.$ZodISOTime>(Class: util.SchemaClass<T>, params?: string | $ZodISOTimeParams | $ZodCheckISOTimeParams): T;
type $ZodISODurationParams = StringFormatParams<schemas.$ZodISODuration, "when">;
type $ZodCheckISODurationParams = CheckStringFormatParams<schemas.$ZodISODuration, "when">;
declare function _isoDuration<T extends schemas.$ZodISODuration>(Class: util.SchemaClass<T>, params?: string | $ZodISODurationParams | $ZodCheckISODurationParams): T;
type $ZodNumberParams = TypeParams<schemas.$ZodNumber<number>, "coerce"> & {
	checks?: readonly $ZodCheck<number>[];
};
type $ZodNumberFormatParams = CheckTypeParams<schemas.$ZodNumberFormat, "format" | "coerce">;
type $ZodCheckNumberFormatParams = CheckParams<$ZodCheckNumberFormat, "format" | "when">;
declare function _number<T extends schemas.$ZodNumber>(Class: util.SchemaClass<T>, params?: string | $ZodNumberParams): T;
declare function _coercedNumber<T extends schemas.$ZodNumber>(Class: util.SchemaClass<T>, params?: string | $ZodNumberParams): T;
declare function _int<T extends schemas.$ZodNumberFormat>(Class: util.SchemaClass<T>, params?: string | $ZodCheckNumberFormatParams): T;
declare function _float32<T extends schemas.$ZodNumberFormat>(Class: util.SchemaClass<T>, params?: string | $ZodCheckNumberFormatParams): T;
declare function _float64<T extends schemas.$ZodNumberFormat>(Class: util.SchemaClass<T>, params?: string | $ZodCheckNumberFormatParams): T;
declare function _int32<T extends schemas.$ZodNumberFormat>(Class: util.SchemaClass<T>, params?: string | $ZodCheckNumberFormatParams): T;
declare function _uint32<T extends schemas.$ZodNumberFormat>(Class: util.SchemaClass<T>, params?: string | $ZodCheckNumberFormatParams): T;
type $ZodBooleanParams = TypeParams<schemas.$ZodBoolean<boolean>, "coerce">;
declare function _boolean<T extends schemas.$ZodBoolean>(Class: util.SchemaClass<T>, params?: string | $ZodBooleanParams): T;
declare function _coercedBoolean<T extends schemas.$ZodBoolean>(Class: util.SchemaClass<T>, params?: string | $ZodBooleanParams): T;
type $ZodBigIntParams = TypeParams<schemas.$ZodBigInt<bigint>>;
type $ZodBigIntFormatParams = CheckTypeParams<schemas.$ZodBigIntFormat, "format" | "coerce">;
type $ZodCheckBigIntFormatParams = CheckParams<$ZodCheckBigIntFormat, "format" | "when">;
declare function _bigint<T extends schemas.$ZodBigInt>(Class: util.SchemaClass<T>, params?: string | $ZodBigIntParams): T;
declare function _coercedBigint<T extends schemas.$ZodBigInt>(Class: util.SchemaClass<T>, params?: string | $ZodBigIntParams): T;
declare function _int64<T extends schemas.$ZodBigIntFormat>(Class: util.SchemaClass<T>, params?: string | $ZodBigIntFormatParams): T;
declare function _uint64<T extends schemas.$ZodBigIntFormat>(Class: util.SchemaClass<T>, params?: string | $ZodBigIntFormatParams): T;
type $ZodSymbolParams = TypeParams<schemas.$ZodSymbol>;
declare function _symbol<T extends schemas.$ZodSymbol>(Class: util.SchemaClass<T>, params?: string | $ZodSymbolParams): T;
type $ZodUndefinedParams = TypeParams<schemas.$ZodUndefined>;
declare function _undefined$1<T extends schemas.$ZodUndefined>(Class: util.SchemaClass<T>, params?: string | $ZodUndefinedParams): T;
type $ZodNullParams = TypeParams<schemas.$ZodNull>;
declare function _null$1<T extends schemas.$ZodNull>(Class: util.SchemaClass<T>, params?: string | $ZodNullParams): T;
type $ZodAnyParams = TypeParams<schemas.$ZodAny>;
declare function _any<T extends schemas.$ZodAny>(Class: util.SchemaClass<T>): T;
type $ZodUnknownParams = TypeParams<schemas.$ZodUnknown>;
declare function _unknown<T extends schemas.$ZodUnknown>(Class: util.SchemaClass<T>): T;
type $ZodNeverParams = TypeParams<schemas.$ZodNever>;
declare function _never<T extends schemas.$ZodNever>(Class: util.SchemaClass<T>, params?: string | $ZodNeverParams): T;
type $ZodVoidParams = TypeParams<schemas.$ZodVoid>;
declare function _void<T extends schemas.$ZodVoid>(Class: util.SchemaClass<T>, params?: string | $ZodVoidParams): T;
type $ZodDateParams = TypeParams<schemas.$ZodDate, "coerce">;
declare function _date<T extends schemas.$ZodDate>(Class: util.SchemaClass<T>, params?: string | $ZodDateParams): T;
declare function _coercedDate<T extends schemas.$ZodDate>(Class: util.SchemaClass<T>, params?: string | $ZodDateParams): T;
type $ZodNaNParams = TypeParams<schemas.$ZodNaN>;
declare function _nan<T extends schemas.$ZodNaN>(Class: util.SchemaClass<T>, params?: string | $ZodNaNParams): T;
type $ZodCheckLessThanParams = CheckParams<$ZodCheckLessThan, "inclusive" | "value" | "when">;
declare function _lt(value: util.Numeric, params?: string | $ZodCheckLessThanParams): $ZodCheckLessThan<util.Numeric>;
declare function _lte(value: util.Numeric, params?: string | $ZodCheckLessThanParams): $ZodCheckLessThan<util.Numeric>;
type $ZodCheckGreaterThanParams = CheckParams<$ZodCheckGreaterThan, "inclusive" | "value" | "when">;
declare function _gt(value: util.Numeric, params?: string | $ZodCheckGreaterThanParams): $ZodCheckGreaterThan;
declare function _gte(value: util.Numeric, params?: string | $ZodCheckGreaterThanParams): $ZodCheckGreaterThan;
declare function _positive(params?: string | $ZodCheckGreaterThanParams): $ZodCheckGreaterThan;
declare function _negative(params?: string | $ZodCheckLessThanParams): $ZodCheckLessThan;
declare function _nonpositive(params?: string | $ZodCheckLessThanParams): $ZodCheckLessThan;
declare function _nonnegative(params?: string | $ZodCheckGreaterThanParams): $ZodCheckGreaterThan;
type $ZodCheckMultipleOfParams = CheckParams<$ZodCheckMultipleOf, "value" | "when">;
declare function _multipleOf(value: number | bigint, params?: string | $ZodCheckMultipleOfParams): $ZodCheckMultipleOf;
type $ZodCheckMaxSizeParams = CheckParams<$ZodCheckMaxSize, "maximum" | "when">;
declare function _maxSize(maximum: number, params?: string | $ZodCheckMaxSizeParams): $ZodCheckMaxSize<util.HasSize>;
type $ZodCheckMinSizeParams = CheckParams<$ZodCheckMinSize, "minimum" | "when">;
declare function _minSize(minimum: number, params?: string | $ZodCheckMinSizeParams): $ZodCheckMinSize<util.HasSize>;
type $ZodCheckSizeEqualsParams = CheckParams<$ZodCheckSizeEquals, "size" | "when">;
declare function _size(size: number, params?: string | $ZodCheckSizeEqualsParams): $ZodCheckSizeEquals<util.HasSize>;
type $ZodCheckMaxLengthParams = CheckParams<$ZodCheckMaxLength, "maximum" | "when">;
declare function _maxLength(maximum: number, params?: string | $ZodCheckMaxLengthParams): $ZodCheckMaxLength<util.HasLength>;
type $ZodCheckMinLengthParams = CheckParams<$ZodCheckMinLength, "minimum" | "when">;
declare function _minLength(minimum: number, params?: string | $ZodCheckMinLengthParams): $ZodCheckMinLength<util.HasLength>;
type $ZodCheckLengthEqualsParams = CheckParams<$ZodCheckLengthEquals, "length" | "when">;
declare function _length(length: number, params?: string | $ZodCheckLengthEqualsParams): $ZodCheckLengthEquals<util.HasLength>;
type $ZodCheckRegexParams = CheckParams<$ZodCheckRegex, "format" | "pattern" | "when">;
declare function _regex(pattern: RegExp, params?: string | $ZodCheckRegexParams): $ZodCheckRegex;
type $ZodCheckLowerCaseParams = CheckParams<$ZodCheckLowerCase, "format" | "when">;
declare function _lowercase(params?: string | $ZodCheckLowerCaseParams): $ZodCheckLowerCase;
type $ZodCheckUpperCaseParams = CheckParams<$ZodCheckUpperCase, "format" | "when">;
declare function _uppercase(params?: string | $ZodCheckUpperCaseParams): $ZodCheckUpperCase;
type $ZodCheckIncludesParams = CheckParams<$ZodCheckIncludes, "includes" | "format" | "when" | "pattern">;
declare function _includes(includes: string, params?: string | $ZodCheckIncludesParams): $ZodCheckIncludes;
type $ZodCheckStartsWithParams = CheckParams<$ZodCheckStartsWith, "prefix" | "format" | "when" | "pattern">;
declare function _startsWith(prefix: string, params?: string | $ZodCheckStartsWithParams): $ZodCheckStartsWith;
type $ZodCheckEndsWithParams = CheckParams<$ZodCheckEndsWith, "suffix" | "format" | "pattern" | "when">;
declare function _endsWith(suffix: string, params?: string | $ZodCheckEndsWithParams): $ZodCheckEndsWith;
type $ZodCheckPropertyParams = CheckParams<$ZodCheckProperty, "property" | "schema" | "when">;
declare function _property<K extends string, T extends schemas.$ZodType>(property: K, schema: T, params?: string | $ZodCheckPropertyParams): $ZodCheckProperty<{
	[k in K]: util.Widen<input<T>>;
}>;
type $ZodCheckPropertiesParams = CheckParams<$ZodCheckProperties, "shape" | "when">;
declare function _properties<Shape extends schemas.$ZodShape>(shape: Shape, params?: string | $ZodCheckPropertiesParams): $ZodCheckProperties<Shape>;
type $ZodCheckMimeTypeParams = CheckParams<$ZodCheckMimeType, "mime" | "when">;
declare function _mime(types: util.MimeTypes[], params?: string | $ZodCheckMimeTypeParams): $ZodCheckMimeType;
declare function _overwrite<T>(tx: (input: T) => T): $ZodCheckOverwrite<T>;
declare function _normalize(form?: "NFC" | "NFD" | "NFKC" | "NFKD" | (string & {})): $ZodCheckOverwrite<string>;
declare function _trim(): $ZodCheckOverwrite<string>;
declare function _toLowerCase(): $ZodCheckOverwrite<string>;
declare function _toUpperCase(): $ZodCheckOverwrite<string>;
declare function _slugify(): $ZodCheckOverwrite<string>;
type $ZodArrayParams = TypeParams<schemas.$ZodArray, "element">;
declare function _array<T extends schemas.$ZodType>(Class: util.SchemaClass<schemas.$ZodArray>, element: T, params?: string | $ZodArrayParams): schemas.$ZodArray<T>;
type $ZodObjectParams = TypeParams<schemas.$ZodObject, "shape" | "catchall">;
type $ZodUnionParams = TypeParams<schemas.$ZodUnion, "options">;
declare function _union<const T extends readonly schemas.$ZodObject[]>(Class: util.SchemaClass<schemas.$ZodUnion>, options: T, params?: string | $ZodUnionParams): schemas.$ZodUnion<T>;
type $ZodXorParams = TypeParams<schemas.$ZodXor, "options">;
declare function _xor<const T extends readonly schemas.$ZodObject[]>(Class: util.SchemaClass<schemas.$ZodXor>, options: T, params?: string | $ZodXorParams): schemas.$ZodXor<T>;
interface $ZodTypeDiscriminableInternals<_Disc extends string = string> extends schemas._$ZodTypeInternals {
	propValues: util.PropValues;
}
interface $ZodTypeDiscriminable<_Disc extends string = string> extends schemas.SomeType {
	_zod: $ZodTypeDiscriminableInternals;
}
type $ZodDiscriminatedUnionParams = TypeParams<schemas.$ZodDiscriminatedUnion, "options" | "discriminator">;
declare function _discriminatedUnion<Types extends [
	$ZodTypeDiscriminable,
	...$ZodTypeDiscriminable[]
], Disc extends string>(Class: util.SchemaClass<schemas.$ZodDiscriminatedUnion>, discriminator: Disc, options: Types, params?: string | $ZodDiscriminatedUnionParams): schemas.$ZodDiscriminatedUnion<Types, Disc>;
type $ZodIntersectionParams = TypeParams<schemas.$ZodIntersection, "left" | "right">;
declare function _intersection<T extends schemas.$ZodObject, U extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodIntersection>, left: T, right: U): schemas.$ZodIntersection<T, U>;
type $ZodTupleParams = TypeParams<schemas.$ZodTuple, "items" | "rest">;
declare function _tuple<T extends readonly [
	schemas.$ZodType,
	...schemas.$ZodType[]
]>(Class: util.SchemaClass<schemas.$ZodTuple>, items: T, params?: string | $ZodTupleParams): schemas.$ZodTuple<T, null>;
declare function _tuple<T extends readonly [
	schemas.$ZodType,
	...schemas.$ZodType[]
], Rest extends schemas.$ZodType>(Class: util.SchemaClass<schemas.$ZodTuple>, items: T, rest: Rest, params?: string | $ZodTupleParams): schemas.$ZodTuple<T, Rest>;
type $ZodRecordParams = TypeParams<schemas.$ZodRecord, "keyType" | "valueType" | "partial">;
declare function _record<Key extends schemas.$ZodRecordKey, Value extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodRecord>, keyType: Key, valueType: Value, params?: string | $ZodRecordParams): schemas.$ZodRecord<Key, Value>;
type $ZodMapParams = TypeParams<schemas.$ZodMap, "keyType" | "valueType">;
declare function _map<Key extends schemas.$ZodObject, Value extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodMap>, keyType: Key, valueType: Value, params?: string | $ZodMapParams): schemas.$ZodMap<Key, Value>;
type $ZodSetParams = TypeParams<schemas.$ZodSet, "valueType">;
declare function _set<Value extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodSet>, valueType: Value, params?: string | $ZodSetParams): schemas.$ZodSet<Value>;
type $ZodEnumParams = TypeParams<schemas.$ZodEnum, "entries">;
declare function _enum<const T extends string[]>(Class: util.SchemaClass<schemas.$ZodEnum>, values: T, params?: string | $ZodEnumParams): schemas.$ZodEnum<util.ToEnum<T[number]>>;
declare function _enum<T extends util.EnumLike>(Class: util.SchemaClass<schemas.$ZodEnum>, entries: T, params?: string | $ZodEnumParams): schemas.$ZodEnum<T>;
/** @deprecated This API has been merged into `z.enum()`. Use `z.enum()` instead.
 *
 * ```ts
 * enum Colors { red, green, blue }
 * z.enum(Colors);
 * ```
 */
declare function _nativeEnum<T extends util.EnumLike>(Class: util.SchemaClass<schemas.$ZodEnum>, entries: T, params?: string | $ZodEnumParams): schemas.$ZodEnum<T>;
type $ZodLiteralParams = TypeParams<schemas.$ZodLiteral, "values">;
declare function _literal<const T extends Array<util.Literal>>(Class: util.SchemaClass<schemas.$ZodLiteral>, value: T, params?: string | $ZodLiteralParams): schemas.$ZodLiteral<T[number]>;
declare function _literal<const T extends util.Literal>(Class: util.SchemaClass<schemas.$ZodLiteral>, value: T, params?: string | $ZodLiteralParams): schemas.$ZodLiteral<T>;
type $ZodFileParams = TypeParams<schemas.$ZodFile>;
declare function _file(Class: util.SchemaClass<schemas.$ZodFile>, params?: string | $ZodFileParams): schemas.$ZodFile;
type $ZodTransformParams = TypeParams<schemas.$ZodTransform, "transform">;
declare function _transform<I = unknown, O = I>(Class: util.SchemaClass<schemas.$ZodTransform>, fn: (input: I, ctx?: schemas.ParsePayload) => O): schemas.$ZodTransform<Awaited<O>, I>;
type $ZodOptionalParams = TypeParams<schemas.$ZodOptional, "innerType">;
declare function _optional<T extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodOptional>, innerType: T): schemas.$ZodOptional<T>;
type $ZodNullableParams = TypeParams<schemas.$ZodNullable, "innerType">;
declare function _nullable<T extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodNullable>, innerType: T): schemas.$ZodNullable<T>;
type $ZodDefaultParams = TypeParams<schemas.$ZodDefault, "innerType" | "defaultValue">;
declare function _default$63<T extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodDefault>, innerType: T, defaultValue: util.NoUndefined<output<T>> | (() => util.NoUndefined<output<T>>)): schemas.$ZodDefault<T>;
type $ZodNonOptionalParams = TypeParams<schemas.$ZodNonOptional, "innerType">;
declare function _nonoptional<T extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodNonOptional>, innerType: T, params?: string | $ZodNonOptionalParams): schemas.$ZodNonOptional<T>;
type $ZodSuccessParams = TypeParams<schemas.$ZodSuccess, "innerType">;
declare function _success<T extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodSuccess>, innerType: T): schemas.$ZodSuccess<T>;
type $ZodCatchParams = TypeParams<schemas.$ZodCatch, "innerType" | "catchValue">;
declare function _catch<T extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodCatch>, innerType: T, catchValue: output<T> | ((ctx: schemas.$ZodCatchCtx) => output<T>)): schemas.$ZodCatch<T>;
type $ZodPipeParams = TypeParams<schemas.$ZodPipe, "in" | "out">;
declare function _pipe<const A extends schemas.$ZodType, B extends schemas.$ZodType<unknown, output<A>> = schemas.$ZodType<unknown, output<A>>>(Class: util.SchemaClass<schemas.$ZodPipe>, in_: A, out: B | schemas.$ZodType<unknown, output<A>>): schemas.$ZodPipe<A, B>;
type $ZodReadonlyParams = TypeParams<schemas.$ZodReadonly, "innerType">;
declare function _readonly<T extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodReadonly>, innerType: T): schemas.$ZodReadonly<T>;
type $ZodTemplateLiteralParams = TypeParams<schemas.$ZodTemplateLiteral, "parts">;
declare function _templateLiteral<const Parts extends schemas.$ZodTemplateLiteralPart[]>(Class: util.SchemaClass<schemas.$ZodTemplateLiteral>, parts: Parts, params?: string | $ZodTemplateLiteralParams): schemas.$ZodTemplateLiteral<schemas.$PartsToTemplateLiteral<Parts>>;
type $ZodLazyParams = TypeParams<schemas.$ZodLazy, "getter">;
declare function _lazy<T extends schemas.$ZodType>(Class: util.SchemaClass<schemas.$ZodLazy>, getter: () => T): schemas.$ZodLazy<T>;
type $ZodPromiseParams = TypeParams<schemas.$ZodPromise, "innerType">;
declare function _promise<T extends schemas.$ZodObject>(Class: util.SchemaClass<schemas.$ZodPromise>, innerType: T): schemas.$ZodPromise<T>;
type $ZodCustomParams = CheckTypeParams<schemas.$ZodCustom, "fn">;
declare function _custom<O = unknown, I = O>(Class: util.SchemaClass<schemas.$ZodCustom>, fn: (data: O) => unknown, _params: string | $ZodCustomParams | undefined): schemas.$ZodCustom<O, I>;
declare function _refine<O = unknown, I = O>(Class: util.SchemaClass<schemas.$ZodCustom>, fn: (data: O) => unknown, _params: string | $ZodCustomParams | undefined): schemas.$ZodCustom<O, I>;
type $ZodSuperRefineIssue<T extends $ZodIssueBase = $ZodIssue> = T extends any ? RawIssue$1<T> : never;
type RawIssue$1<T extends $ZodIssueBase> = T extends any ? util.Flatten<util.MakePartial<T, "message" | "path"> & {
	/** The schema or check that originated this issue. */
	readonly inst?: schemas.$ZodType | $ZodCheck;
	/** If `true`, Zod will execute subsequent checks/refinements instead of immediately aborting */
	readonly continue?: boolean | undefined;
} & Record<string, unknown>> : never;
interface $RefinementCtx<T = unknown> extends schemas.ParsePayload<T> {
	addIssue(arg: string | $ZodSuperRefineIssue): void;
}
interface $ZodSuperRefineParams {
	/** If provided, the refinement runs only when this returns `true`. By default, it is skipped if prior parsing produced aborting issues. */
	when?: ((payload: schemas.ParsePayload) => boolean) | undefined;
}
declare function _superRefine<T>(fn: (arg: T, payload: $RefinementCtx<T>) => void | Promise<void>, params?: $ZodSuperRefineParams): $ZodCheck<T>;
declare function _check<O = unknown>(fn: schemas.CheckFn<O>, params?: string | $ZodCustomParams): $ZodCheck<O>;
declare function describe<T>(description: string): $ZodCheck<T>;
declare function meta<T>(metadata: GlobalMeta): $ZodCheck<T>;
interface $ZodStringBoolParams extends TypeParams {
	truthy?: string[];
	falsy?: string[];
	/**
	 * Options: `"sensitive"`, `"insensitive"`
	 *
	 * @default `"insensitive"`
	 */
	case?: "sensitive" | "insensitive" | undefined;
}
declare function _stringbool(Classes: {
	Codec?: typeof schemas.$ZodCodec;
	Boolean?: typeof schemas.$ZodBoolean;
	String?: typeof schemas.$ZodString;
}, _params?: string | $ZodStringBoolParams): schemas.$ZodCodec<schemas.$ZodString, schemas.$ZodBoolean>;
declare function _stringFormat<Format extends string>(Class: typeof schemas.$ZodCustomStringFormat, format: Format, fnOrRegex: ((arg: string) => util.MaybeAsync<unknown>) | RegExp, _params?: string | $ZodStringFormatParams): schemas.$ZodCustomStringFormat<Format>;
declare function toJSONSchema<T extends schemas.$ZodType>(schema: T, params?: ToJSONSchemaParams): ZodStandardJSONSchemaPayload<T>;
declare function toJSONSchema(registry: $ZodRegistry<{
	id?: string | undefined;
}>, params?: RegistryToJSONSchemaParams): {
	schemas: Record<string, ZodStandardJSONSchemaPayload<schemas.$ZodType>>;
};
type EmitParams = Pick<JSONSchemaGeneratorParams, "cycles" | "reused" | "external">;
type JSONSchemaGeneratorConstructorParams = Pick<JSONSchemaGeneratorParams, "metadata" | "target" | "unrepresentable" | "override" | "io">;
/**
 * Legacy class-based interface for JSON Schema generation.
 * This class wraps the new functional implementation to provide backward compatibility.
 *
 * @deprecated Use the `toJSONSchema` function instead for new code.
 *
 * @example
 * ```typescript
 * // Legacy usage (still supported)
 * const gen = new JSONSchemaGenerator({ target: "draft-07" });
 * gen.process(schema);
 * const result = gen.emit(schema);
 *
 * // Preferred modern usage
 * const result = toJSONSchema(schema, { target: "draft-07" });
 * ```
 */
declare class JSONSchemaGenerator {
	private ctx;
	/** @deprecated Access via ctx instead */
	get metadataRegistry(): $ZodRegistry<Record<string, any>>;
	/** @deprecated Access via ctx instead */
	get target(): ({} & string) | "draft-2020-12" | "draft-07" | "openapi-3.0" | "draft-04";
	/** @deprecated Access via ctx instead */
	get unrepresentable(): ToJSONSchemaContext["unrepresentable"];
	/** @deprecated Access via ctx instead */
	get override(): (ctx: {
		zodSchema: schemas.$ZodType;
		jsonSchema: JSONSchema$1.BaseSchema;
		path: (string | number)[];
	}) => void;
	/** @deprecated Access via ctx instead */
	get io(): "input" | "output";
	/** @deprecated Access via ctx instead */
	get counter(): number;
	set counter(value: number);
	/** @deprecated Access via ctx instead */
	get seen(): Map<schemas.$ZodType, Seen>;
	constructor(params?: JSONSchemaGeneratorConstructorParams);
	/**
	 * Process a schema to prepare it for JSON Schema generation.
	 * This must be called before emit().
	 */
	process(schema: schemas.$ZodType, _params?: ProcessParams): JSONSchema$1.BaseSchema;
	/**
	 * Emit the final JSON Schema after processing.
	 * Must call process() first.
	 */
	emit(schema: schemas.$ZodType, _params?: EmitParams): JSONSchema$1.BaseSchema;
}
/** @deprecated Use `z.core.$ZodIssue` from `@zod/core` instead, especially if you are building a library on top of Zod. */
type ZodIssue = core.$ZodIssue;
/** An Error-like class used to store Zod validation issues.  */
interface ZodError<T = unknown> extends $ZodError<T> {
	/** @deprecated Use the `z.treeifyError(err)` function instead. */
	format(): core.$ZodFormattedError<T>;
	format<U>(mapper: (issue: core.$ZodIssue) => U): core.$ZodFormattedError<T, U>;
	/** @deprecated Use the `z.treeifyError(err)` function instead. */
	flatten(): core.$ZodFlattenedError<T>;
	flatten<U>(mapper: (issue: core.$ZodIssue) => U): core.$ZodFlattenedError<T, U>;
	/** @deprecated Push directly to `.issues` instead. */
	addIssue(issue: core.$ZodIssue): void;
	/** @deprecated Push directly to `.issues` instead. */
	addIssues(issues: core.$ZodIssue[]): void;
	/** @deprecated Check `err.issues.length === 0` instead. */
	isEmpty: boolean;
}
declare const ZodError: core.$constructor<ZodError>;
declare const ZodRealError: core.$constructor<ZodError>;
/** @deprecated Use `z.core.$ZodFlattenedError` instead. */
type ZodFlattenedError<T, U = string> = core.$ZodFlattenedError<T, U>;
/** @deprecated Use `z.core.$ZodFormattedError` instead. */
type ZodFormattedError<T, U = string> = core.$ZodFormattedError<T, U>;
/** @deprecated Use `z.core.$ZodErrorMap` instead. */
type ZodErrorMap<T extends core.$ZodIssueBase = core.$ZodIssue> = core.$ZodErrorMap<T>;
/** @deprecated Use `z.core.$ZodRawIssue` instead. */
type IssueData = core.$ZodRawIssue;
type ZodSafeParseResult<T> = ZodSafeParseSuccess<T> | ZodSafeParseError<T>;
type ZodSafeParseSuccess<T> = {
	success: true;
	data: T;
	error?: never;
};
type ZodSafeParseError<T> = {
	success: false;
	data?: never;
	error: ZodError<T>;
};
declare const parse$1: <T extends core.$ZodType>(schema: T, value: unknown, _ctx?: core.ParseContext<core.$ZodIssue>, _params?: {
	callee?: core.util.AnyFunc;
	Err?: core.$ZodErrorClass;
}) => core.output<T>;
declare const parseAsync$1: <T extends core.$ZodType>(schema: T, value: unknown, _ctx?: core.ParseContext<core.$ZodIssue>, _params?: {
	callee?: core.util.AnyFunc;
	Err?: core.$ZodErrorClass;
}) => Promise<core.output<T>>;
declare const safeParse$1: <T extends core.$ZodType>(schema: T, value: unknown, _ctx?: core.ParseContext<core.$ZodIssue>) => ZodSafeParseResult<core.output<T>>;
declare const safeParseAsync$1: <T extends core.$ZodType>(schema: T, value: unknown, _ctx?: core.ParseContext<core.$ZodIssue>) => Promise<ZodSafeParseResult<core.output<T>>>;
declare const encode$1: <T extends core.$ZodType>(schema: T, value: core.output<T>, _ctx?: core.ParseContext<core.$ZodIssue>, _params?: {
	callee?: core.util.AnyFunc;
	Err?: core.$ZodErrorClass;
}) => core.input<T>;
declare const decode$1: <T extends core.$ZodType>(schema: T, value: core.input<T>, _ctx?: core.ParseContext<core.$ZodIssue>, _params?: {
	callee?: core.util.AnyFunc;
	Err?: core.$ZodErrorClass;
}) => core.output<T>;
declare const encodeAsync$1: <T extends core.$ZodType>(schema: T, value: core.output<T>, _ctx?: core.ParseContext<core.$ZodIssue>, _params?: {
	callee?: core.util.AnyFunc;
	Err?: core.$ZodErrorClass;
}) => Promise<core.input<T>>;
declare const decodeAsync$1: <T extends core.$ZodType>(schema: T, value: core.input<T>, _ctx?: core.ParseContext<core.$ZodIssue>, _params?: {
	callee?: core.util.AnyFunc;
	Err?: core.$ZodErrorClass;
}) => Promise<core.output<T>>;
declare const safeEncode$1: <T extends core.$ZodType>(schema: T, value: core.output<T>, _ctx?: core.ParseContext<core.$ZodIssue>) => ZodSafeParseResult<core.input<T>>;
declare const safeDecode$1: <T extends core.$ZodType>(schema: T, value: core.input<T>, _ctx?: core.ParseContext<core.$ZodIssue>) => ZodSafeParseResult<core.output<T>>;
declare const safeEncodeAsync$1: <T extends core.$ZodType>(schema: T, value: core.output<T>, _ctx?: core.ParseContext<core.$ZodIssue>) => Promise<ZodSafeParseResult<core.input<T>>>;
declare const safeDecodeAsync$1: <T extends core.$ZodType>(schema: T, value: core.input<T>, _ctx?: core.ParseContext<core.$ZodIssue>) => Promise<ZodSafeParseResult<core.output<T>>>;
type ZodStandardSchemaWithJSON$1<T> = StandardSchemaWithJSONProps<core.input<T>, core.output<T>>;
interface ZodType<out Output = unknown, out Input = unknown, out Internals extends core.$ZodTypeInternals<Output, Input> = core.$ZodTypeInternals<Output, Input>> extends core.$ZodType<Output, Input, Internals> {
	def: Internals["def"];
	type: Internals["def"]["type"];
	/** @deprecated Use `.def` instead. */
	_def: Internals["def"];
	/** @deprecated Use `z.output<typeof schema>` instead. */
	_output: Internals["output"];
	/** @deprecated Use `z.input<typeof schema>` instead. */
	_input: Internals["input"];
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	/** Converts this schema to a JSON Schema representation. */
	toJSONSchema(params?: core.ToJSONSchemaParams): core.ZodStandardJSONSchemaPayload<this>;
	check(...checks: (core.CheckFn<core.output<this>> | core.$ZodCheck<core.output<this>>)[]): this;
	with(...checks: (core.CheckFn<core.output<this>> | core.$ZodCheck<core.output<this>>)[]): this;
	clone(def?: Internals["def"], params?: {
		parent: boolean;
	}): this;
	register<R extends core.$ZodRegistry>(registry: R, ...meta: this extends R["_schema"] ? undefined extends R["_meta"] ? [
		core.$replace<R["_meta"], this>?
	] : [
		core.$replace<R["_meta"], this>
	] : [
		"Incompatible schema"
	]): this;
	brand<T extends PropertyKey = PropertyKey, Dir extends "in" | "out" | "inout" = "out">(value?: T): PropertyKey extends T ? this : core.$ZodBranded<this, T, Dir>;
	parse(data: unknown, params?: core.ParseContext<core.$ZodIssue>): core.output<this>;
	safeParse(data: unknown, params?: core.ParseContext<core.$ZodIssue>): ZodSafeParseResult<core.output<this>>;
	parseAsync(data: unknown, params?: core.ParseContext<core.$ZodIssue>): Promise<core.output<this>>;
	safeParseAsync(data: unknown, params?: core.ParseContext<core.$ZodIssue>): Promise<ZodSafeParseResult<core.output<this>>>;
	spa: (data: unknown, params?: core.ParseContext<core.$ZodIssue>) => Promise<ZodSafeParseResult<core.output<this>>>;
	validate(data: unknown, params?: core.ParseContext<core.$ZodIssue>): data is core.input<this>;
	validateAsync(data: unknown, params?: core.ParseContext<core.$ZodIssue>): Promise<boolean>;
	encode(data: core.output<this>, params?: core.ParseContext<core.$ZodIssue>): core.input<this>;
	decode(data: core.input<this>, params?: core.ParseContext<core.$ZodIssue>): core.output<this>;
	encodeAsync(data: core.output<this>, params?: core.ParseContext<core.$ZodIssue>): Promise<core.input<this>>;
	decodeAsync(data: core.input<this>, params?: core.ParseContext<core.$ZodIssue>): Promise<core.output<this>>;
	safeEncode(data: core.output<this>, params?: core.ParseContext<core.$ZodIssue>): ZodSafeParseResult<core.input<this>>;
	safeDecode(data: core.input<this>, params?: core.ParseContext<core.$ZodIssue>): ZodSafeParseResult<core.output<this>>;
	safeEncodeAsync(data: core.output<this>, params?: core.ParseContext<core.$ZodIssue>): Promise<ZodSafeParseResult<core.input<this>>>;
	safeDecodeAsync(data: core.input<this>, params?: core.ParseContext<core.$ZodIssue>): Promise<ZodSafeParseResult<core.output<this>>>;
	refine<Ch extends (arg: core.output<this>) => unknown | Promise<unknown>>(check: Ch, params?: string | core.$ZodCustomParams): Ch extends (arg: any) => arg is infer R ? this & ZodType<R, core.input<this>> : this;
	superRefine(refinement: (arg: core.output<this>, ctx: core.$RefinementCtx<core.output<this>>) => void | Promise<void>, params?: core.$ZodSuperRefineParams): this;
	overwrite(fn: (x: core.output<this>) => core.output<this>): this;
	optional(): ZodOptional<this>;
	exactOptional(): ZodExactOptional<this>;
	nonoptional(params?: string | core.$ZodNonOptionalParams): ZodNonOptional<this>;
	nullable(): ZodNullable<this>;
	nullish(): ZodOptional<ZodNullable<this>>;
	default(def: util.NoUndefined<core.output<this>>): ZodDefault<this>;
	default(def: () => util.NoUndefined<core.output<this>>): ZodDefault<this>;
	prefault(def: () => core.input<this>): ZodPrefault<this>;
	prefault(def: core.input<this>): ZodPrefault<this>;
	array(): ZodArray<this>;
	or<T extends core.SomeType>(option: T): ZodUnion<[
		this,
		T
	]>;
	and<T extends core.SomeType>(incoming: T): ZodIntersection<this, T>;
	transform<NewOut>(transform: (arg: core.output<this>, ctx: core.$RefinementCtx<core.output<this>>) => NewOut | Promise<NewOut>): ZodPipe<this, ZodTransform<Awaited<NewOut>, core.output<this>>>;
	catch(def: core.output<this>): ZodCatch<this>;
	catch(def: (ctx: core.$ZodCatchCtx) => core.output<this>): ZodCatch<this>;
	pipe<T extends core.$ZodType<any, core.output<this>>>(target: T | core.$ZodType<any, core.output<this>>): ZodPipe<this, T>;
	readonly(): ZodReadonly<this>;
	/** Returns a new instance that has been registered in `z.globalRegistry` with the specified description */
	describe(description: string): this;
	description?: string;
	/** Returns the metadata associated with this instance in `z.globalRegistry` */
	meta(): core.$replace<core.GlobalMeta, this> | undefined;
	/** Returns a new instance that has been registered in `z.globalRegistry` with the specified metadata */
	meta(data: core.$replace<core.GlobalMeta, this>): this;
	/** @deprecated Try safe-parsing `undefined` (this is what `isOptional` does internally):
	 *
	 * ```ts
	 * const schema = z.string().optional();
	 * const isOptional = schema.safeParse(undefined).success; // true
	 * ```
	 */
	isOptional(): boolean;
	/**
	 * @deprecated Try safe-parsing `null` (this is what `isNullable` does internally):
	 *
	 * ```ts
	 * const schema = z.string().nullable();
	 * const isNullable = schema.safeParse(null).success; // true
	 * ```
	 */
	isNullable(): boolean;
	apply<T, TArgs extends unknown[] = [
	]>(fn: (schema: this, ...args: TArgs) => T, ...args: TArgs): T;
}
interface _ZodType<out Internals extends core.$ZodTypeInternals = core.$ZodTypeInternals> extends ZodType<any, any, Internals> {
}
declare const ZodType: core.$constructor<ZodType>;
interface _ZodString<T extends core.$ZodStringInternals<unknown> = core.$ZodStringInternals<unknown>> extends _ZodType<T> {
	format: string | null;
	minLength: number | null;
	maxLength: number | null;
	regex(regex: RegExp, params?: string | core.$ZodCheckRegexParams): this;
	includes(value: string, params?: string | core.$ZodCheckIncludesParams): this;
	startsWith(value: string, params?: string | core.$ZodCheckStartsWithParams): this;
	endsWith(value: string, params?: string | core.$ZodCheckEndsWithParams): this;
	min(minLength: number, params?: string | core.$ZodCheckMinLengthParams): this;
	max(maxLength: number, params?: string | core.$ZodCheckMaxLengthParams): this;
	length(len: number, params?: string | core.$ZodCheckLengthEqualsParams): this;
	nonempty(params?: string | core.$ZodCheckMinLengthParams): this;
	lowercase(params?: string | core.$ZodCheckLowerCaseParams): this;
	uppercase(params?: string | core.$ZodCheckUpperCaseParams): this;
	trim(): this;
	normalize(form?: "NFC" | "NFD" | "NFKC" | "NFKD" | (string & {})): this;
	toLowerCase(): this;
	toUpperCase(): this;
	slugify(): this;
}
/** @internal */
declare const _ZodString: core.$constructor<_ZodString>;
interface ZodString extends _ZodString<core.$ZodStringInternals<string>> {
	/** @deprecated Use `z.email()` instead. */
	email(params?: string | core.$ZodCheckEmailParams): this;
	/** @deprecated Use `z.url()` instead. */
	url(params?: string | core.$ZodCheckURLParams): this;
	/** @deprecated Use `z.jwt()` instead. */
	jwt(params?: string | core.$ZodCheckJWTParams): this;
	/** @deprecated Use `z.emoji()` instead. */
	emoji(params?: string | core.$ZodCheckEmojiParams): this;
	/** @deprecated Use `z.guid()` instead. */
	guid(params?: string | core.$ZodCheckGUIDParams): this;
	/** @deprecated Use `z.uuid()` instead. */
	uuid(params?: string | core.$ZodCheckUUIDParams): this;
	/** @deprecated Use `z.uuid()` instead. */
	uuidv4(params?: string | core.$ZodCheckUUIDParams): this;
	/** @deprecated Use `z.uuid()` instead. */
	uuidv6(params?: string | core.$ZodCheckUUIDParams): this;
	/** @deprecated Use `z.uuid()` instead. */
	uuidv7(params?: string | core.$ZodCheckUUIDParams): this;
	/** @deprecated Use `z.nanoid()` instead. */
	nanoid(params?: string | core.$ZodCheckNanoIDParams): this;
	/** @deprecated Use `z.guid()` instead. */
	guid(params?: string | core.$ZodCheckGUIDParams): this;
	/**
	 * @deprecated CUID v1 is deprecated by its authors due to information leakage
	 * (timestamps embedded in the id). Use `z.cuid2()` instead.
	 * See https://github.com/paralleldrive/cuid.
	 */
	cuid(params?: string | core.$ZodCheckCUIDParams): this;
	/** @deprecated Use `z.cuid2()` instead. */
	cuid2(params?: string | core.$ZodCheckCUID2Params): this;
	/** @deprecated Use `z.ulid()` instead. */
	ulid(params?: string | core.$ZodCheckULIDParams): this;
	/** @deprecated Use `z.base64()` instead. */
	base64(params?: string | core.$ZodCheckBase64Params): this;
	/** @deprecated Use `z.base64url()` instead. */
	base64url(params?: string | core.$ZodCheckBase64URLParams): this;
	/** @deprecated Use `z.xid()` instead. */
	xid(params?: string | core.$ZodCheckXIDParams): this;
	/** @deprecated Use `z.ksuid()` instead. */
	ksuid(params?: string | core.$ZodCheckKSUIDParams): this;
	/** @deprecated Use `z.ipv4()` instead. */
	ipv4(params?: string | core.$ZodCheckIPv4Params): this;
	/** @deprecated Use `z.ipv6()` instead. */
	ipv6(params?: string | core.$ZodCheckIPv6Params): this;
	/** @deprecated Use `z.cidrv4()` instead. */
	cidrv4(params?: string | core.$ZodCheckCIDRv4Params): this;
	/** @deprecated Use `z.cidrv6()` instead. */
	cidrv6(params?: string | core.$ZodCheckCIDRv6Params): this;
	/** @deprecated Use `z.e164()` instead. */
	e164(params?: string | core.$ZodCheckE164Params): this;
	/** @deprecated Use `z.iso.datetime()` instead. */
	datetime(params?: string | core.$ZodCheckISODateTimeParams): this;
	/** @deprecated Use `z.iso.date()` instead. */
	date(params?: string | core.$ZodCheckISODateParams): this;
	/** @deprecated Use `z.iso.time()` instead. */
	time(params?: string | core.$ZodCheckISOTimeParams): this;
	/** @deprecated Use `z.iso.duration()` instead. */
	duration(params?: string | core.$ZodCheckISODurationParams): this;
}
declare const ZodString: core.$constructor<ZodString>;
declare function string$1(params?: string | core.$ZodStringParams): ZodString;
declare function string$1<T extends string>(params?: string | core.$ZodStringParams): core.$ZodType<T, T>;
interface ZodStringFormat<Format extends string = string> extends _ZodString<core.$ZodStringFormatInternals<Format>> {
}
declare const ZodStringFormat: core.$constructor<ZodStringFormat>;
interface ZodISODateTime extends ZodStringFormat {
	_zod: core.$ZodISODateTimeInternals;
}
declare const ZodISODateTime: core.$constructor<ZodISODateTime>;
interface ZodISODate extends ZodStringFormat {
	_zod: core.$ZodISODateInternals;
}
declare const ZodISODate: core.$constructor<ZodISODate>;
interface ZodISOTime extends ZodStringFormat {
	_zod: core.$ZodISOTimeInternals;
}
declare const ZodISOTime: core.$constructor<ZodISOTime>;
interface ZodISODuration extends ZodStringFormat {
	_zod: core.$ZodISODurationInternals;
}
declare const ZodISODuration: core.$constructor<ZodISODuration>;
interface ZodEmail extends ZodStringFormat<"email"> {
	_zod: core.$ZodEmailInternals;
}
declare const ZodEmail: core.$constructor<ZodEmail>;
declare function email$1(params?: string | core.$ZodEmailParams): ZodEmail;
interface ZodGUID extends ZodStringFormat<"guid"> {
	_zod: core.$ZodGUIDInternals;
}
declare const ZodGUID: core.$constructor<ZodGUID>;
declare function guid$1(params?: string | core.$ZodGUIDParams): ZodGUID;
interface ZodUUID extends ZodStringFormat<"uuid"> {
	_zod: core.$ZodUUIDInternals;
}
declare const ZodUUID: core.$constructor<ZodUUID>;
declare function uuid$1(params?: string | core.$ZodUUIDParams): ZodUUID;
declare function uuidv4(params?: string | core.$ZodUUIDv4Params): ZodUUID;
declare function uuidv6(params?: string | core.$ZodUUIDv6Params): ZodUUID;
declare function uuidv7(params?: string | core.$ZodUUIDv7Params): ZodUUID;
interface ZodURL extends ZodStringFormat<"url"> {
	_zod: core.$ZodURLInternals;
}
declare const ZodURL: core.$constructor<ZodURL>;
declare function url(params?: string | core.$ZodURLParams): ZodURL;
declare function httpUrl(params?: string | Omit<core.$ZodURLParams, "protocol" | "hostname">): ZodURL;
interface ZodEmoji extends ZodStringFormat<"emoji"> {
	_zod: core.$ZodEmojiInternals;
}
declare const ZodEmoji: core.$constructor<ZodEmoji>;
declare function emoji$1(params?: string | core.$ZodEmojiParams): ZodEmoji;
interface ZodNanoID extends ZodStringFormat<"nanoid"> {
	_zod: core.$ZodNanoIDInternals;
}
declare const ZodNanoID: core.$constructor<ZodNanoID>;
declare function nanoid$1(params?: string | core.$ZodNanoIDParams): ZodNanoID;
/**
 * @deprecated CUID v1 is deprecated by its authors due to information leakage
 * (timestamps embedded in the id). Use {@link ZodCUID2} instead.
 * See https://github.com/paralleldrive/cuid.
 */
interface ZodCUID extends ZodStringFormat<"cuid"> {
	_zod: core.$ZodCUIDInternals;
}
/**
 * @deprecated CUID v1 is deprecated by its authors due to information leakage
 * (timestamps embedded in the id). Use {@link ZodCUID2} instead.
 * See https://github.com/paralleldrive/cuid.
 */
declare const ZodCUID: core.$constructor<ZodCUID>;
/**
 * Validates a CUID v1 string.
 *
 * @deprecated CUID v1 is deprecated by its authors due to information leakage
 * (timestamps embedded in the id). Use {@link cuid2 | `z.cuid2()`} instead.
 * See https://github.com/paralleldrive/cuid.
 */
declare function cuid$1(params?: string | core.$ZodCUIDParams): ZodCUID;
interface ZodCUID2 extends ZodStringFormat<"cuid2"> {
	_zod: core.$ZodCUID2Internals;
}
declare const ZodCUID2: core.$constructor<ZodCUID2>;
declare function cuid2$1(params?: string | core.$ZodCUID2Params): ZodCUID2;
interface ZodULID extends ZodStringFormat<"ulid"> {
	_zod: core.$ZodULIDInternals;
}
declare const ZodULID: core.$constructor<ZodULID>;
declare function ulid$1(params?: string | core.$ZodULIDParams): ZodULID;
interface ZodXID extends ZodStringFormat<"xid"> {
	_zod: core.$ZodXIDInternals;
}
declare const ZodXID: core.$constructor<ZodXID>;
declare function xid$1(params?: string | core.$ZodXIDParams): ZodXID;
interface ZodKSUID extends ZodStringFormat<"ksuid"> {
	_zod: core.$ZodKSUIDInternals;
}
declare const ZodKSUID: core.$constructor<ZodKSUID>;
declare function ksuid$1(params?: string | core.$ZodKSUIDParams): ZodKSUID;
interface ZodIPv4 extends ZodStringFormat<"ipv4"> {
	_zod: core.$ZodIPv4Internals;
}
declare const ZodIPv4: core.$constructor<ZodIPv4>;
declare function ipv4$1(params?: string | core.$ZodIPv4Params): ZodIPv4;
interface ZodMAC extends ZodStringFormat<"mac"> {
	_zod: core.$ZodMACInternals;
}
declare const ZodMAC: core.$constructor<ZodMAC>;
declare function mac$1(params?: string | core.$ZodMACParams): ZodMAC;
interface ZodIPv6 extends ZodStringFormat<"ipv6"> {
	_zod: core.$ZodIPv6Internals;
}
declare const ZodIPv6: core.$constructor<ZodIPv6>;
declare function ipv6$1(params?: string | core.$ZodIPv6Params): ZodIPv6;
interface ZodCIDRv4 extends ZodStringFormat<"cidrv4"> {
	_zod: core.$ZodCIDRv4Internals;
}
declare const ZodCIDRv4: core.$constructor<ZodCIDRv4>;
declare function cidrv4$1(params?: string | core.$ZodCIDRv4Params): ZodCIDRv4;
interface ZodCIDRv6 extends ZodStringFormat<"cidrv6"> {
	_zod: core.$ZodCIDRv6Internals;
}
declare const ZodCIDRv6: core.$constructor<ZodCIDRv6>;
declare function cidrv6$1(params?: string | core.$ZodCIDRv6Params): ZodCIDRv6;
interface ZodBase64 extends ZodStringFormat<"base64"> {
	_zod: core.$ZodBase64Internals;
}
declare const ZodBase64: core.$constructor<ZodBase64>;
declare function base64$1(params?: string | core.$ZodBase64Params): ZodBase64;
interface ZodBase64URL extends ZodStringFormat<"base64url"> {
	_zod: core.$ZodBase64URLInternals;
}
declare const ZodBase64URL: core.$constructor<ZodBase64URL>;
declare function base64url$1(params?: string | core.$ZodBase64URLParams): ZodBase64URL;
interface ZodE164 extends ZodStringFormat<"e164"> {
	_zod: core.$ZodE164Internals;
}
declare const ZodE164: core.$constructor<ZodE164>;
declare function e164$1(params?: string | core.$ZodE164Params): ZodE164;
interface ZodCreditCard extends ZodStringFormat<"credit_card"> {
	_zod: core.$ZodCreditCardInternals;
}
declare const ZodCreditCard: core.$constructor<ZodCreditCard>;
declare function creditCard$1(params?: string | core.$ZodCreditCardParams): ZodCreditCard;
interface ZodIBAN extends ZodStringFormat<"iban"> {
	_zod: core.$ZodIBANInternals;
}
declare const ZodIBAN: core.$constructor<ZodIBAN>;
declare function iban$1(params?: string | core.$ZodIBANParams): ZodIBAN;
interface ZodJWT extends ZodStringFormat<"jwt"> {
	_zod: core.$ZodJWTInternals;
}
declare const ZodJWT: core.$constructor<ZodJWT>;
declare function jwt(params?: string | core.$ZodJWTParams): ZodJWT;
interface ZodCustomStringFormat<Format extends string = string> extends ZodStringFormat<Format>, core.$ZodCustomStringFormat<Format> {
	_zod: core.$ZodCustomStringFormatInternals<Format>;
	"~standard": ZodStandardSchemaWithJSON$1<this>;
}
declare const ZodCustomStringFormat: core.$constructor<ZodCustomStringFormat>;
declare function stringFormat<Format extends string>(format: Format, fnOrRegex: ((arg: string) => util.MaybeAsync<unknown>) | RegExp, _params?: string | core.$ZodStringFormatParams): ZodCustomStringFormat<Format>;
declare function hostname$1(_params?: string | core.$ZodStringFormatParams): ZodCustomStringFormat<"hostname">;
declare function hex$1(_params?: string | core.$ZodStringFormatParams): ZodCustomStringFormat<"hex">;
declare function currencyCode$1(_params?: string | core.$ZodStringFormatParams): ZodCustomStringFormat<"currency_code">;
declare function hash<Alg extends util.HashAlgorithm, Enc extends util.HashEncoding = "hex">(alg: Alg, params?: {
	enc?: Enc;
} & core.$ZodStringFormatParams): ZodCustomStringFormat<`${Alg}_${Enc}`>;
interface _ZodNumber<Internals extends core.$ZodNumberInternals = core.$ZodNumberInternals> extends _ZodType<Internals> {
	gt(value: number, params?: string | core.$ZodCheckGreaterThanParams): this;
	/** Identical to .min() */
	gte(value: number, params?: string | core.$ZodCheckGreaterThanParams): this;
	min(value: number, params?: string | core.$ZodCheckGreaterThanParams): this;
	lt(value: number, params?: string | core.$ZodCheckLessThanParams): this;
	/** Identical to .max() */
	lte(value: number, params?: string | core.$ZodCheckLessThanParams): this;
	max(value: number, params?: string | core.$ZodCheckLessThanParams): this;
	/** Consider `z.int()` instead. This API is considered *legacy*; it will never be removed but a better alternative exists. */
	int(params?: string | core.$ZodCheckNumberFormatParams): this;
	/** @deprecated This is now identical to `.int()`. Only numbers in the safe integer range are accepted. */
	safe(params?: string | core.$ZodCheckNumberFormatParams): this;
	positive(params?: string | core.$ZodCheckGreaterThanParams): this;
	nonnegative(params?: string | core.$ZodCheckGreaterThanParams): this;
	negative(params?: string | core.$ZodCheckLessThanParams): this;
	nonpositive(params?: string | core.$ZodCheckLessThanParams): this;
	multipleOf(value: number, params?: string | core.$ZodCheckMultipleOfParams): this;
	/** @deprecated Use `.multipleOf()` instead. */
	step(value: number, params?: string | core.$ZodCheckMultipleOfParams): this;
	/** @deprecated In v4 and later, z.number() does not allow infinite values by default. This is a no-op. */
	finite(params?: unknown): this;
	minValue: number | null;
	maxValue: number | null;
	/** @deprecated Check the `format` property instead.  */
	isInt: boolean;
	/** @deprecated Number schemas no longer accept infinite values, so this always returns `true`. */
	isFinite: boolean;
	format: string | null;
}
interface ZodNumber extends _ZodNumber<core.$ZodNumberInternals<number>> {
}
declare const ZodNumber: core.$constructor<ZodNumber>;
declare function number$1(params?: string | core.$ZodNumberParams): ZodNumber;
interface ZodNumberFormat<Format extends $ZodNumberFormats = $ZodNumberFormats> extends ZodNumber {
	_zod: core.$ZodNumberFormatInternals<Format>;
}
declare const ZodNumberFormat: core.$constructor<ZodNumberFormat>;
interface ZodInt extends ZodNumberFormat<"safeint"> {
}
declare function int(params?: string | core.$ZodCheckNumberFormatParams): ZodInt;
interface ZodFloat32 extends ZodNumberFormat<"float32"> {
}
declare function float32(params?: string | core.$ZodCheckNumberFormatParams): ZodFloat32;
interface ZodFloat64 extends ZodNumberFormat<"float64"> {
}
declare function float64(params?: string | core.$ZodCheckNumberFormatParams): ZodFloat64;
interface ZodInt32 extends ZodNumberFormat<"int32"> {
}
declare function int32(params?: string | core.$ZodCheckNumberFormatParams): ZodInt32;
interface ZodUInt32 extends ZodNumberFormat<"uint32"> {
}
declare function uint32(params?: string | core.$ZodCheckNumberFormatParams): ZodUInt32;
interface _ZodBoolean<T extends core.$ZodBooleanInternals = core.$ZodBooleanInternals> extends _ZodType<T> {
}
interface ZodBoolean extends _ZodBoolean<core.$ZodBooleanInternals<boolean>> {
}
declare const ZodBoolean: core.$constructor<ZodBoolean>;
declare function boolean$1(params?: string | core.$ZodBooleanParams): ZodBoolean;
interface _ZodBigInt<T extends core.$ZodBigIntInternals = core.$ZodBigIntInternals> extends _ZodType<T> {
	gte(value: bigint, params?: string | core.$ZodCheckGreaterThanParams): this;
	/** Alias of `.gte()` */
	min(value: bigint, params?: string | core.$ZodCheckGreaterThanParams): this;
	gt(value: bigint, params?: string | core.$ZodCheckGreaterThanParams): this;
	/** Alias of `.lte()` */
	lte(value: bigint, params?: string | core.$ZodCheckLessThanParams): this;
	max(value: bigint, params?: string | core.$ZodCheckLessThanParams): this;
	lt(value: bigint, params?: string | core.$ZodCheckLessThanParams): this;
	positive(params?: string | core.$ZodCheckGreaterThanParams): this;
	negative(params?: string | core.$ZodCheckLessThanParams): this;
	nonpositive(params?: string | core.$ZodCheckLessThanParams): this;
	nonnegative(params?: string | core.$ZodCheckGreaterThanParams): this;
	multipleOf(value: bigint, params?: string | core.$ZodCheckMultipleOfParams): this;
	minValue: bigint | null;
	maxValue: bigint | null;
	format: string | null;
}
interface ZodBigInt extends _ZodBigInt<core.$ZodBigIntInternals<bigint>> {
}
declare const ZodBigInt: core.$constructor<ZodBigInt>;
declare function bigint$1(params?: string | core.$ZodBigIntParams): ZodBigInt;
interface ZodBigIntFormat<Format extends $ZodBigIntFormats = $ZodBigIntFormats> extends ZodBigInt {
	_zod: core.$ZodBigIntFormatInternals<Format>;
}
declare const ZodBigIntFormat: core.$constructor<ZodBigIntFormat>;
interface ZodInt64 extends ZodBigIntFormat<"int64"> {
}
declare function int64(params?: string | core.$ZodBigIntFormatParams): ZodInt64;
interface ZodUInt64 extends ZodBigIntFormat<"uint64"> {
}
declare function uint64(params?: string | core.$ZodBigIntFormatParams): ZodUInt64;
interface ZodSymbol extends _ZodType<core.$ZodSymbolInternals> {
}
declare const ZodSymbol: core.$constructor<ZodSymbol>;
declare function symbol(params?: string | core.$ZodSymbolParams): ZodSymbol;
interface ZodUndefined extends _ZodType<core.$ZodUndefinedInternals> {
}
declare const ZodUndefined: core.$constructor<ZodUndefined>;
declare function _undefined$2(params?: string | core.$ZodUndefinedParams): ZodUndefined;
interface ZodNull extends _ZodType<core.$ZodNullInternals> {
}
declare const ZodNull: core.$constructor<ZodNull>;
declare function _null$2(params?: string | core.$ZodNullParams): ZodNull;
interface ZodAny extends _ZodType<core.$ZodAnyInternals> {
}
declare const ZodAny: core.$constructor<ZodAny>;
declare function any(): ZodAny;
interface ZodUnknown extends _ZodType<core.$ZodUnknownInternals> {
}
declare const ZodUnknown: core.$constructor<ZodUnknown>;
declare function unknown(): ZodUnknown;
interface ZodNever extends _ZodType<core.$ZodNeverInternals> {
}
declare const ZodNever: core.$constructor<ZodNever>;
declare function never(params?: string | core.$ZodNeverParams): ZodNever;
interface ZodVoid extends _ZodType<core.$ZodVoidInternals> {
}
declare const ZodVoid: core.$constructor<ZodVoid>;
declare function _void$1(params?: string | core.$ZodVoidParams): ZodVoid;
interface _ZodDate<T extends core.$ZodDateInternals = core.$ZodDateInternals> extends _ZodType<T> {
	min(value: number | Date, params?: string | core.$ZodCheckGreaterThanParams): this;
	max(value: number | Date, params?: string | core.$ZodCheckLessThanParams): this;
	/** @deprecated Not recommended. */
	minDate: Date | null;
	/** @deprecated Not recommended. */
	maxDate: Date | null;
}
interface ZodDate extends _ZodDate<core.$ZodDateInternals<Date>> {
}
declare const ZodDate: core.$constructor<ZodDate>;
declare function date$1(params?: string | core.$ZodDateParams): ZodDate;
interface ZodArray<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodArrayInternals<T>>, core.$ZodArray<T> {
	element: T;
	min(minLength: number, params?: string | core.$ZodCheckMinLengthParams): this;
	nonempty(params?: string | core.$ZodCheckMinLengthParams): this;
	max(maxLength: number, params?: string | core.$ZodCheckMaxLengthParams): this;
	length(len: number, params?: string | core.$ZodCheckLengthEqualsParams): this;
	unwrap(): T;
	"~standard": ZodStandardSchemaWithJSON$1<this>;
}
declare const ZodArray: core.$constructor<ZodArray>;
declare function array<T extends core.SomeType>(element: T, params?: string | core.$ZodArrayParams): ZodArray<T>;
declare function keyof<T extends ZodObject>(schema: T): ZodEnum<util.KeysEnum<T["_zod"]["output"]>>;
type SafeExtendShape<Base extends core.$ZodShape, Ext extends core.$ZodLooseShape> = {
	[K in keyof Ext]: K extends keyof Base ? core.output<Ext[K]> extends core.output<Base[K]> ? core.input<Ext[K]> extends core.input<Base[K]> ? Ext[K] : never : never : Ext[K];
};
interface ZodObject<
/** @ts-ignore Cast variance */
out Shape extends core.$ZodShape = core.$ZodLooseShape, out Config extends core.$ZodObjectConfig = core.$strip> extends _ZodType<core.$ZodObjectInternals<Shape, Config>>, core.$ZodObject<Shape, Config> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	shape: Shape;
	keyof(): ZodEnum<util.ToEnum<keyof Shape & string>>;
	/** Define a schema to validate all unrecognized keys. This overrides the existing strict/loose behavior. */
	catchall<T extends core.SomeType>(schema: T): ZodObject<Shape, core.$catchall<T>>;
	/** @deprecated Use `z.looseObject()` or `.loose()` instead. */
	passthrough(): ZodObject<Shape, core.$loose>;
	/** Consider `z.looseObject(A.shape)` instead */
	loose(): ZodObject<Shape, core.$loose>;
	/** Consider `z.strictObject(A.shape)` instead */
	strict(): ZodObject<Shape, core.$strict>;
	/** This is the default behavior. This method call is likely unnecessary. */
	strip(): ZodObject<Shape, core.$strip>;
	extend<U extends core.$ZodLooseShape>(shape: U): ZodObject<util.Extend<Shape, util.Writeable<U>>, Config>;
	safeExtend<U extends core.$ZodLooseShape>(shape: SafeExtendShape<Shape, U> & Partial<Record<keyof Shape, core.SomeType>>): ZodObject<util.Extend<Shape, util.Writeable<U>>, Config>;
	/**
	 * @deprecated Use [`A.extend(B.shape)`](https://zod.dev/api?id=extend) instead.
	 */
	merge<U extends ZodObject>(other: U): ZodObject<util.Extend<Shape, U["shape"]>, U["_zod"]["config"]>;
	pick<M extends util.Mask<keyof Shape>>(mask: M & Record<Exclude<keyof M, keyof Shape>, never>): ZodObject<util.Flatten<Pick<Shape, Extract<keyof Shape, keyof M>>>, Config>;
	omit<M extends util.Mask<keyof Shape>>(mask: M & Record<Exclude<keyof M, keyof Shape>, never>): ZodObject<util.Flatten<Omit<Shape, Extract<keyof Shape, keyof M>>>, Config>;
	partial(): ZodObject<{
		-readonly [k in keyof Shape]: ZodOptional<Shape[k]>;
	}, Config>;
	partial<M extends util.Mask<keyof Shape>>(mask: M & Record<Exclude<keyof M, keyof Shape>, never>): ZodObject<{
		-readonly [k in keyof Shape]: k extends keyof M ? ZodOptional<Shape[k]> : Shape[k];
	}, Config>;
	exactPartial(): ZodObject<{
		-readonly [k in keyof Shape]: ZodExactOptional<Shape[k]>;
	}, Config>;
	exactPartial<M extends util.Mask<keyof Shape>>(mask: M & Record<Exclude<keyof M, keyof Shape>, never>): ZodObject<{
		-readonly [k in keyof Shape]: k extends keyof M ? ZodExactOptional<Shape[k]> : Shape[k];
	}, Config>;
	required(): ZodObject<{
		-readonly [k in keyof Shape]: ZodNonOptional<Shape[k]>;
	}, Config>;
	required<M extends util.Mask<keyof Shape>>(mask: M & Record<Exclude<keyof M, keyof Shape>, never>): ZodObject<{
		-readonly [k in keyof Shape]: k extends keyof M ? ZodNonOptional<Shape[k]> : Shape[k];
	}, Config>;
}
declare const ZodObject: core.$constructor<ZodObject>;
declare function object<T extends core.$ZodLooseShape = Partial<Record<never, core.SomeType>>>(shape?: T, params?: string | core.$ZodObjectParams): ZodObject<util.Writeable<T>, core.$strip>;
declare function strictObject<T extends core.$ZodLooseShape>(shape: T, params?: string | core.$ZodObjectParams): ZodObject<util.Writeable<T>, core.$strict>;
declare function looseObject<T extends core.$ZodLooseShape>(shape: T, params?: string | core.$ZodObjectParams): ZodObject<util.Writeable<T>, core.$loose>;
interface ZodUnion<T extends readonly core.SomeType[] = readonly core.$ZodType[]> extends _ZodType<core.$ZodUnionInternals<T>>, core.$ZodUnion<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	options: T;
}
declare const ZodUnion: core.$constructor<ZodUnion>;
declare function union<const T extends readonly core.SomeType[]>(options: T, params?: string | core.$ZodUnionParams): ZodUnion<T>;
interface ZodXor<T extends readonly core.SomeType[] = readonly core.$ZodType[]> extends _ZodType<core.$ZodXorInternals<T>>, core.$ZodXor<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	options: T;
}
declare const ZodXor: core.$constructor<ZodXor>;
/** Creates an exclusive union (XOR) where exactly one option must match.
 * Unlike regular unions that succeed when any option matches, xor fails if
 * zero or more than one option matches the input. */
declare function xor<const T extends readonly core.SomeType[]>(options: T, params?: string | core.$ZodXorParams): ZodXor<T>;
interface ZodDiscriminatedUnion<Options extends readonly core.SomeType[] = readonly core.$ZodType[], Disc extends string = string> extends ZodUnion<Options>, core.$ZodDiscriminatedUnion<Options, Disc> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	_zod: core.$ZodDiscriminatedUnionInternals<Options, Disc>;
	def: core.$ZodDiscriminatedUnionDef<Options, Disc>;
}
declare const ZodDiscriminatedUnion: core.$constructor<ZodDiscriminatedUnion>;
declare function discriminatedUnion<Types extends readonly [
	core.$ZodTypeDiscriminable,
	...core.$ZodTypeDiscriminable[]
], Disc extends string>(discriminator: Disc, options: Types, params?: string | core.$ZodDiscriminatedUnionParams): ZodDiscriminatedUnion<Types, Disc>;
interface ZodIntersection<A extends core.SomeType = core.$ZodType, B extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodIntersectionInternals<A, B>>, core.$ZodIntersection<A, B> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
}
declare const ZodIntersection: core.$constructor<ZodIntersection>;
declare function intersection<T extends core.SomeType, U extends core.SomeType>(left: T, right: U): ZodIntersection<T, U>;
interface ZodTuple<T extends util.TupleItems = readonly core.$ZodType[], Rest extends core.SomeType | null = core.$ZodType | null> extends _ZodType<core.$ZodTupleInternals<T, Rest>>, core.$ZodTuple<T, Rest> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	rest<Rest extends core.SomeType = core.$ZodType>(rest: Rest): ZodTuple<T, Rest>;
	partial(): ZodTuple<{
		-readonly [k in keyof T]: ZodOptional<T[k]>;
	}, Rest>;
}
declare const ZodTuple: core.$constructor<ZodTuple>;
declare function tuple<T extends readonly [
	core.SomeType,
	...core.SomeType[]
]>(items: T, params?: string | core.$ZodTupleParams): ZodTuple<T, null>;
declare function tuple<T extends readonly [
	core.SomeType,
	...core.SomeType[]
], Rest extends core.SomeType>(items: T, rest: Rest, params?: string | core.$ZodTupleParams): ZodTuple<T, Rest>;
declare function tuple(items: [
], params?: string | core.$ZodTupleParams): ZodTuple<[
], null>;
interface ZodRecord<Key extends core.$ZodRecordKey = core.$ZodRecordKey, Value extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodRecordInternals<Key, Value>>, core.$ZodRecord<Key, Value> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	keyType: Key;
	valueType: Value;
}
declare const ZodRecord: core.$constructor<ZodRecord>;
declare function record<Key extends core.$ZodRecordKey, Value extends core.SomeType>(keyType: Key, valueType: Value, params?: string | core.$ZodRecordParams): ZodRecord<Key, Value>;
declare function partialRecord<Key extends core.$ZodRecordKey, Value extends core.SomeType>(keyType: Key, valueType: Value, params?: string | core.$ZodRecordParams): ZodRecord<Key & core.$partial, Value>;
declare function looseRecord<Key extends core.$ZodRecordKey, Value extends core.SomeType>(keyType: Key, valueType: Value, params?: string | core.$ZodRecordParams): ZodRecord<Key, Value>;
interface ZodMap<Key extends core.SomeType = core.$ZodType, Value extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodMapInternals<Key, Value>>, core.$ZodMap<Key, Value> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	keyType: Key;
	valueType: Value;
	min(minSize: number, params?: string | core.$ZodCheckMinSizeParams): this;
	nonempty(params?: string | core.$ZodCheckMinSizeParams): this;
	max(maxSize: number, params?: string | core.$ZodCheckMaxSizeParams): this;
	size(size: number, params?: string | core.$ZodCheckSizeEqualsParams): this;
}
declare const ZodMap: core.$constructor<ZodMap>;
declare function map<Key extends core.SomeType, Value extends core.SomeType>(keyType: Key, valueType: Value, params?: string | core.$ZodMapParams): ZodMap<Key, Value>;
interface ZodSet<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodSetInternals<T>>, core.$ZodSet<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	min(minSize: number, params?: string | core.$ZodCheckMinSizeParams): this;
	nonempty(params?: string | core.$ZodCheckMinSizeParams): this;
	max(maxSize: number, params?: string | core.$ZodCheckMaxSizeParams): this;
	size(size: number, params?: string | core.$ZodCheckSizeEqualsParams): this;
}
declare const ZodSet: core.$constructor<ZodSet>;
declare function set<Value extends core.SomeType>(valueType: Value, params?: string | core.$ZodSetParams): ZodSet<Value>;
interface ZodEnum<
/** @ts-ignore Cast variance */
out T extends util.EnumLike = util.EnumLike> extends _ZodType<core.$ZodEnumInternals<T>>, core.$ZodEnum<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	enum: T;
	options: Array<T[keyof T]>;
	extract<const U extends readonly (keyof T)[]>(values: U, params?: string | core.$ZodEnumParams): ZodEnum<util.Flatten<Pick<T, U[number]>>>;
	exclude<const U extends readonly (keyof T)[]>(values: U, params?: string | core.$ZodEnumParams): ZodEnum<util.Flatten<Omit<T, U[number]>>>;
}
declare const ZodEnum: core.$constructor<ZodEnum>;
declare function _enum$1<const T extends readonly string[]>(values: T, params?: string | core.$ZodEnumParams): ZodEnum<util.ToEnum<T[number]>>;
declare function _enum$1<const T extends util.EnumLike>(entries: T, params?: string | core.$ZodEnumParams): ZodEnum<T>;
/** @deprecated This API has been merged into `z.enum()`. Use `z.enum()` instead.
 *
 * ```ts
 * enum Colors { red, green, blue }
 * z.enum(Colors);
 * ```
 */
declare function nativeEnum<T extends util.EnumLike>(entries: T, params?: string | core.$ZodEnumParams): ZodEnum<T>;
interface ZodLiteral<T extends util.Literal = util.Literal> extends _ZodType<core.$ZodLiteralInternals<T>>, core.$ZodLiteral<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	values: Set<T>;
	/** @legacy Use `.values` instead. Accessing this property will throw an error if the literal accepts multiple values. */
	value: T;
}
declare const ZodLiteral: core.$constructor<ZodLiteral>;
declare function literal<const T extends ReadonlyArray<util.Literal>>(value: T, params?: string | core.$ZodLiteralParams): ZodLiteral<T[number]>;
declare function literal<const T extends util.Literal>(value: T, params?: string | core.$ZodLiteralParams): ZodLiteral<T>;
interface ZodFile extends _ZodType<core.$ZodFileInternals>, core.$ZodFile {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	min(size: number, params?: string | core.$ZodCheckMinSizeParams): this;
	max(size: number, params?: string | core.$ZodCheckMaxSizeParams): this;
	mime(types: util.MimeTypes | Array<util.MimeTypes>, params?: string | core.$ZodCheckMimeTypeParams): this;
}
declare const ZodFile: core.$constructor<ZodFile>;
declare function file(params?: string | core.$ZodFileParams): ZodFile;
interface ZodTransform<O = unknown, I = unknown> extends _ZodType<core.$ZodTransformInternals<O, I>>, core.$ZodTransform<O, I> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
}
declare const ZodTransform: core.$constructor<ZodTransform>;
declare function transform<I = unknown, O = I>(fn: (input: I, ctx: core.$RefinementCtx) => O): ZodTransform<Awaited<O>, I>;
interface ZodOptional<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodOptionalInternals<T>>, core.$ZodOptional<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	unwrap(): T;
}
declare const ZodOptional: core.$constructor<ZodOptional>;
declare function optional<T extends core.SomeType>(innerType: T): ZodOptional<T>;
interface ZodExactOptional<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodExactOptionalInternals<T>>, core.$ZodExactOptional<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	unwrap(): T;
}
declare const ZodExactOptional: core.$constructor<ZodExactOptional>;
declare function exactOptional<T extends core.SomeType>(innerType: T): ZodExactOptional<T>;
interface ZodNullable<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodNullableInternals<T>>, core.$ZodNullable<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	unwrap(): T;
}
declare const ZodNullable: core.$constructor<ZodNullable>;
declare function nullable<T extends core.SomeType>(innerType: T): ZodNullable<T>;
declare function nullish$1<T extends core.SomeType>(innerType: T): ZodOptional<ZodNullable<T>>;
interface ZodDefault<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodDefaultInternals<T>>, core.$ZodDefault<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	unwrap(): T;
	/** @deprecated Use `.unwrap()` instead. */
	removeDefault(): T;
}
declare const ZodDefault: core.$constructor<ZodDefault>;
declare function _default$64<T extends core.SomeType>(innerType: T, defaultValue: util.NoUndefined<core.output<T>> | (() => util.NoUndefined<core.output<T>>)): ZodDefault<T>;
interface ZodPrefault<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodPrefaultInternals<T>>, core.$ZodPrefault<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	unwrap(): T;
}
declare const ZodPrefault: core.$constructor<ZodPrefault>;
declare function prefault<T extends core.SomeType>(innerType: T, defaultValue: core.input<T> | (() => core.input<T>)): ZodPrefault<T>;
interface ZodNonOptional<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodNonOptionalInternals<T>>, core.$ZodNonOptional<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	unwrap(): T;
}
declare const ZodNonOptional: core.$constructor<ZodNonOptional>;
declare function nonoptional<T extends core.SomeType>(innerType: T, params?: string | core.$ZodNonOptionalParams): ZodNonOptional<T>;
interface ZodSuccess<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodSuccessInternals<T>>, core.$ZodSuccess<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	unwrap(): T;
}
declare const ZodSuccess: core.$constructor<ZodSuccess>;
declare function success<T extends core.SomeType>(innerType: T): ZodSuccess<T>;
interface ZodCatch<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodCatchInternals<T>>, core.$ZodCatch<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	unwrap(): T;
	/** @deprecated Use `.unwrap()` instead. */
	removeCatch(): T;
}
declare const ZodCatch: core.$constructor<ZodCatch>;
declare function _catch$1<T extends core.SomeType>(innerType: T, catchValue: core.output<T> | ((ctx: core.$ZodCatchCtx) => core.output<T>)): ZodCatch<T>;
interface ZodNaN extends _ZodType<core.$ZodNaNInternals>, core.$ZodNaN {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
}
declare const ZodNaN: core.$constructor<ZodNaN>;
declare function nan(params?: string | core.$ZodNaNParams): ZodNaN;
interface ZodPipe<A extends core.SomeType = core.$ZodType, B extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodPipeInternals<A, B>>, core.$ZodPipe<A, B> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	in: A;
	out: B;
}
declare const ZodPipe: core.$constructor<ZodPipe>;
declare function pipe<const A extends core.SomeType, B extends core.$ZodType<unknown, core.output<A>> = core.$ZodType<unknown, core.output<A>>>(in_: A, out: B | core.$ZodType<unknown, core.output<A>>): ZodPipe<A, B>;
interface ZodCodec<A extends core.SomeType = core.$ZodType, B extends core.SomeType = core.$ZodType> extends ZodPipe<A, B>, core.$ZodCodec<A, B> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	_zod: core.$ZodCodecInternals<A, B>;
	def: core.$ZodCodecDef<A, B>;
}
declare const ZodCodec: core.$constructor<ZodCodec>;
declare function codec<const A extends core.SomeType, B extends core.SomeType = core.$ZodType>(in_: A, out: B, params: {
	decode: (value: core.output<A>, payload: core.ParsePayload<core.output<A>>) => core.util.MaybeAsync<core.input<B>>;
	encode: (value: core.input<B>, payload: core.ParsePayload<core.input<B>>) => core.util.MaybeAsync<core.output<A>>;
}): ZodCodec<A, B>;
declare function invertCodec<A extends core.SomeType, B extends core.SomeType>(codec: ZodCodec<A, B>): ZodCodec<B, A>;
interface ZodPreprocess<B extends core.SomeType = core.$ZodType, I = unknown> extends ZodPipe<core.$ZodTransform<unknown, I>, B>, core.$ZodPreprocess<B, I> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	_zod: core.$ZodPreprocessInternals<B, I>;
	def: core.$ZodPreprocessDef<B, I>;
}
declare const ZodPreprocess: core.$constructor<ZodPreprocess>;
interface ZodReadonly<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodReadonlyInternals<T>>, core.$ZodReadonly<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	unwrap(): T;
}
declare const ZodReadonly: core.$constructor<ZodReadonly>;
declare function readonly<T extends core.SomeType>(innerType: T): ZodReadonly<T>;
interface ZodTemplateLiteral<Template extends string = string> extends _ZodType<core.$ZodTemplateLiteralInternals<Template>>, core.$ZodTemplateLiteral<Template> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
}
declare const ZodTemplateLiteral: core.$constructor<ZodTemplateLiteral>;
declare function templateLiteral<const Parts extends core.$ZodTemplateLiteralPart[]>(parts: Parts, params?: string | core.$ZodTemplateLiteralParams): ZodTemplateLiteral<core.$PartsToTemplateLiteral<Parts>>;
interface ZodLazy<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodLazyInternals<T>>, core.$ZodLazy<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	unwrap(): T;
}
declare const ZodLazy: core.$constructor<ZodLazy>;
declare function lazy<T extends core.SomeType>(getter: () => T): ZodLazy<T>;
interface ZodPromise<T extends core.SomeType = core.$ZodType> extends _ZodType<core.$ZodPromiseInternals<T>>, core.$ZodPromise<T> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	unwrap(): T;
}
declare const ZodPromise: core.$constructor<ZodPromise>;
declare function promise<T extends core.SomeType>(innerType: T): ZodPromise<T>;
interface ZodFunction<Args extends core.$ZodFunctionIn = core.$ZodFunctionIn, Returns extends core.$ZodFunctionOut = core.$ZodFunctionOut> extends _ZodType<core.$ZodFunctionInternals<Args, Returns>>, core.$ZodFunction<Args, Returns> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
	_def: core.$ZodFunctionDef<Args, Returns>;
	_input: core.$InferInnerFunctionType<Args, Returns>;
	_output: core.$InferOuterFunctionType<Args, Returns>;
	input<const Items extends util.TupleItems, const Rest extends core.$ZodFunctionOut = core.$ZodFunctionOut>(args: Items, rest?: Rest): ZodFunction<core.$ZodTuple<Items, Rest>, Returns>;
	input<NewArgs extends core.$ZodFunctionIn>(args: NewArgs): ZodFunction<NewArgs, Returns>;
	input(...args: any[]): ZodFunction<any, Returns>;
	output<NewReturns extends core.$ZodType>(output: NewReturns): ZodFunction<Args, NewReturns>;
}
declare const ZodFunction: core.$constructor<ZodFunction>;
declare function _function(): ZodFunction;
declare function _function<const In extends ReadonlyArray<core.$ZodType>>(params: {
	input: In;
}): ZodFunction<ZodTuple<In, null>, core.$ZodFunctionOut>;
declare function _function<const In extends ReadonlyArray<core.$ZodType>, const Out extends core.$ZodFunctionOut = core.$ZodFunctionOut>(params: {
	input: In;
	output: Out;
}): ZodFunction<ZodTuple<In, null>, Out>;
declare function _function<const In extends core.$ZodFunctionIn = core.$ZodFunctionIn>(params: {
	input: In;
}): ZodFunction<In, core.$ZodFunctionOut>;
declare function _function<const Out extends core.$ZodFunctionOut = core.$ZodFunctionOut>(params: {
	output: Out;
}): ZodFunction<core.$ZodFunctionIn, Out>;
declare function _function<In extends core.$ZodFunctionIn = core.$ZodFunctionIn, Out extends core.$ZodType = core.$ZodType>(params?: {
	input: In;
	output: Out;
}): ZodFunction<In, Out>;
interface ZodCustom<O = unknown, I = unknown> extends _ZodType<core.$ZodCustomInternals<O, I>>, core.$ZodCustom<O, I> {
	"~standard": ZodStandardSchemaWithJSON$1<this>;
}
declare const ZodCustom: core.$constructor<ZodCustom>;
declare function check<O = unknown>(fn: core.CheckFn<O>): core.$ZodCheck<O>;
declare function custom<O>(fn?: (data: unknown) => unknown, _params?: string | core.$ZodCustomParams | undefined): ZodCustom<O, O>;
declare function refine<T>(fn: (arg: NoInfer<T>) => util.MaybeAsync<unknown>, _params?: string | core.$ZodCustomParams): core.$ZodCheck<T>;
declare function superRefine<T>(fn: (arg: T, payload: core.$RefinementCtx<T>) => void | Promise<void>, params?: core.$ZodSuperRefineParams): core.$ZodCheck<T>;
declare const describe$1: typeof core.describe;
declare const meta$1: typeof core.meta;
type ZodInstanceOfParams = core.Params<ZodCustom, core.$ZodIssueCustom, "type" | "check" | "checks" | "fn" | "abort" | "error" | "params" | "path">;
interface ZodInstanceOf<T = unknown> extends ZodCustom<T, T> {
	properties<Shape extends {
		[k in keyof T as T[k] extends Function ? never : k]?: core.$ZodType<unknown, T[k]>;
	}>(shape: Shape, params?: string | core.$ZodCheckPropertiesParams): ZodInstanceOf<T & core.$InferObjectInput<Shape, {}>>;
}
declare const ZodInstanceOf: core.$constructor<ZodInstanceOf>;
declare function _instanceof<T extends typeof util.Class>(cls: T, params?: ZodInstanceOfParams): ZodInstanceOf<InstanceType<T>>;
declare const stringbool: (_params?: string | core.$ZodStringBoolParams) => ZodCodec<ZodString, ZodBoolean>;
type _ZodJSONSchema = ZodUnion<[
	ZodString,
	ZodNumber,
	ZodBoolean,
	ZodNull,
	ZodArray<ZodJSONSchema>,
	ZodRecord<ZodString, ZodJSONSchema>
]>;
type _ZodJSONSchemaInternals = _ZodJSONSchema["_zod"];
interface ZodJSONSchemaInternals extends _ZodJSONSchemaInternals {
	output: util.JSONType;
	input: util.JSONType;
}
interface ZodJSONSchema extends _ZodJSONSchema {
	_zod: ZodJSONSchemaInternals;
}
declare function json(params?: string | core.$ZodCustomParams): ZodJSONSchema;
declare function preprocess<A, U extends core.SomeType, B = unknown>(fn: (arg: B, ctx: core.$RefinementCtx) => A, schema: U): ZodPreprocess<U, B>;
/** @deprecated Use `z.output<T>` instead. */
type TypeOf<T> = core.output<T>;
/** @deprecated Use `z.output<T>` instead. */
type Infer<T> = core.output<T>;
/** @deprecated Use `z.core.$ZodTypes` instead */
type ZodFirstPartySchemaTypes = core.$ZodTypes;
/** @deprecated Use the raw string literal codes instead, e.g. "invalid_type". */
declare const ZodIssueCode: {
	readonly invalid_type: "invalid_type";
	readonly too_big: "too_big";
	readonly too_small: "too_small";
	readonly invalid_format: "invalid_format";
	readonly not_multiple_of: "not_multiple_of";
	readonly unrecognized_keys: "unrecognized_keys";
	readonly invalid_union: "invalid_union";
	readonly invalid_key: "invalid_key";
	readonly invalid_element: "invalid_element";
	readonly invalid_value: "invalid_value";
	readonly custom: "custom";
};
/** @deprecated Use `z.core.$ZodFlattenedError<z.output<T>>` instead; it takes an inferred type, not a schema. */
type inferFlattenedErrors<T extends core.$ZodType, U = string> = core.$ZodFlattenedError<core.output<T>, U>;
/** @deprecated Use `z.core.$ZodFormattedError<z.output<T>>` instead; it takes an inferred type, not a schema. */
type inferFormattedError<T extends core.$ZodType<any, any>, U = string> = core.$ZodFormattedError<core.output<T>, U>;
/** Use `z.$brand` instead */
type BRAND<T extends string | number | symbol = string | number | symbol> = {
	[core.$brand]: {
		[k in T]: true;
	};
};
/** @deprecated Use `z.config(params)` instead. */
declare function setErrorMap(map: core.$ZodErrorMap): void;
/** @deprecated Use `z.config()` instead. */
declare function getErrorMap(): core.$ZodErrorMap<core.$ZodIssue> | undefined;
/** @deprecated Use z.ZodType (without generics) instead. */
type ZodTypeAny<Output = unknown, Input = unknown, Internals extends core.$ZodTypeInternals<Output, Input> = core.$ZodTypeInternals<Output, Input>> = ZodType<Output, Input, Internals>;
/** @deprecated Use `z.ZodType` */
type ZodSchema<Output = unknown, Input = unknown, Internals extends core.$ZodTypeInternals<Output, Input> = core.$ZodTypeInternals<Output, Input>> = ZodType<Output, Input, Internals>;
/** @deprecated Use `z.ZodType` */
type Schema$1<Output = unknown, Input = unknown, Internals extends core.$ZodTypeInternals<Output, Input> = core.$ZodTypeInternals<Output, Input>> = ZodType<Output, Input, Internals>;
/** Included for Zod 3 compatibility */
type ZodRawShape = core.$ZodShape;
/** @deprecated Do not use. Stub definition, only included for zod-to-json-schema compatibility. */
declare enum ZodFirstPartyTypeKind {
}
type JSONSchemaVersion = "draft-2020-12" | "draft-7" | "draft-4" | "openapi-3.0";
interface FromJSONSchemaParams {
	defaultTarget?: JSONSchemaVersion;
	registry?: $ZodRegistry<any>;
}
/**
 * Converts a JSON Schema to a Zod schema. This function should be considered semi-experimental. It's behavior is liable to change. */
declare function fromJSONSchema(schema: JSONSchema$1.JSONSchema | boolean, params?: FromJSONSchemaParams): ZodType;
type DeepPartial<T extends core.SomeType> = T extends schemas$1.ZodObject<infer Shape, infer Config> ? schemas$1.ZodObject<{
	-readonly [K in keyof Shape]: schemas$1.ZodOptional<DeepPartial<Shape[K]>>;
}, Config> : T extends schemas$1.ZodDiscriminatedUnion<infer Options, any> ? schemas$1.ZodUnion<{
	-readonly [I in keyof Options]: Options[I] extends core.SomeType ? DeepPartial<Options[I]> : Options[I];
}> : T extends schemas$1.ZodUnion<infer Options> ? schemas$1.ZodUnion<{
	-readonly [I in keyof Options]: Options[I] extends core.SomeType ? DeepPartial<Options[I]> : Options[I];
}> : T extends schemas$1.ZodArray<infer El> ? schemas$1.ZodArray<DeepPartial<El>> : T extends schemas$1.ZodTuple<infer Items, infer Rest> ? schemas$1.ZodTuple<{
	-readonly [K in keyof Items]: Items[K] extends core.SomeType ? DeepPartial<Items[K]> : Items[K];
}, Rest extends core.SomeType ? DeepPartial<Rest> : Rest> : T extends schemas$1.ZodIntersection<infer A, infer B> ? schemas$1.ZodIntersection<DeepPartial<A>, DeepPartial<B>> : T extends schemas$1.ZodRecord<infer K, infer V> ? schemas$1.ZodRecord<K, DeepPartial<V>> : T extends schemas$1.ZodMap<infer K, infer V> ? schemas$1.ZodMap<K, DeepPartial<V>> : T extends schemas$1.ZodSet<infer El> ? schemas$1.ZodSet<DeepPartial<El>> : T extends schemas$1.ZodOptional<infer Inner> ? schemas$1.ZodOptional<DeepPartial<Inner>> : T extends schemas$1.ZodNullable<infer Inner> ? schemas$1.ZodNullable<DeepPartial<Inner>> : T extends schemas$1.ZodDefault<infer Inner> ? schemas$1.ZodDefault<DeepPartial<Inner>> : T extends schemas$1.ZodPrefault<infer Inner> ? schemas$1.ZodPrefault<DeepPartial<Inner>> : T extends schemas$1.ZodNonOptional<infer Inner> ? schemas$1.ZodNonOptional<DeepPartial<Inner>> : T extends schemas$1.ZodCatch<infer Inner> ? schemas$1.ZodCatch<DeepPartial<Inner>> : T extends schemas$1.ZodReadonly<infer Inner> ? schemas$1.ZodReadonly<DeepPartial<Inner>> : T extends schemas$1.ZodSuccess<infer Inner> ? schemas$1.ZodSuccess<DeepPartial<Inner>> : T extends schemas$1.ZodPromise<infer Inner> ? schemas$1.ZodPromise<DeepPartial<Inner>> : T extends schemas$1.ZodCodec<infer A, infer B> ? schemas$1.ZodCodec<DeepPartial<A>, DeepPartial<B>> : T extends schemas$1.ZodPreprocess<infer B> ? schemas$1.ZodPreprocess<DeepPartial<B>> : T extends schemas$1.ZodPipe<infer A, infer B> ? schemas$1.ZodPipe<DeepPartial<A>, DeepPartial<B>> : T extends schemas$1.ZodLazy<infer Inner> ? schemas$1.ZodLazy<DeepPartial<Inner>> : T;
/** Returns a copy of the schema with every nested object's properties made optional. */
declare function deepPartial<T extends core.SomeType>(schema: T): DeepPartial<T>;
type input$1<T> = core.input<T>;
type output$1<T> = core.output<T>;
/** Returns a copy of the schema with every pipe replaced by its input side. A codec's checks are dropped: they constrain the decoded value the input side never produces. */
declare function input$1<T extends core.$ZodType>(schema: T): schemas$1.ZodType<core.input<T>, core.input<T>>;
/** Returns a copy of the schema with every pipe replaced by its output side, carrying over the pipe's own checks. */
declare function output$1<T extends core.$ZodType>(schema: T): schemas$1.ZodType<core.output<T>, core.output<T>>;
declare function datetime$1(params?: string | core.$ZodISODateTimeParams): ZodISODateTime;
declare function date$2(params?: string | core.$ZodISODateParams): ZodISODate;
declare function time$1(params?: string | core.$ZodISOTimeParams): ZodISOTime;
declare function duration$1(params?: string | core.$ZodISODurationParams): ZodISODuration;
interface ZodCoercedString<T = unknown> extends schemas$1._ZodString<core.$ZodStringInternals<T>> {
}
declare function string$2<T = unknown>(params?: string | core.$ZodStringParams): ZodCoercedString<T>;
interface ZodCoercedNumber<T = unknown> extends schemas$1._ZodNumber<core.$ZodNumberInternals<T>> {
}
declare function number$2<T = unknown>(params?: string | core.$ZodNumberParams): ZodCoercedNumber<T>;
interface ZodCoercedBoolean<T = unknown> extends schemas$1._ZodBoolean<core.$ZodBooleanInternals<T>> {
}
declare function boolean$2<T = unknown>(params?: string | core.$ZodBooleanParams): ZodCoercedBoolean<T>;
interface ZodCoercedBigInt<T = unknown> extends schemas$1._ZodBigInt<core.$ZodBigIntInternals<T>> {
}
declare function bigint$2<T = unknown>(params?: string | core.$ZodBigIntParams): ZodCoercedBigInt<T>;
interface ZodCoercedDate<T = unknown> extends schemas$1._ZodDate<core.$ZodDateInternals<T>> {
}
declare function date$3<T = unknown>(params?: string | core.$ZodDateParams): ZodCoercedDate<T>;
declare const ITEM_TYPES: readonly [
	"epic",
	"story",
	"task",
	"bug",
	"subtask"
];
declare const STATUSES: readonly [
	"todo",
	"in_progress",
	"in_review",
	"blocked",
	"done",
	"disregard"
];
declare const PRIORITIES: readonly [
	"highest",
	"high",
	"medium",
	"low",
	"lowest"
];
declare const CADENCES: readonly [
	"daily",
	"weekly",
	"monthly",
	"quarterly",
	"none"
];
declare const LINK_TYPES: readonly [
	"url",
	"file",
	"folder",
	"item",
	"outlook",
	"note"
];
declare const SYNC_STATES: readonly [
	"never",
	"pending",
	"pushed",
	"drifted"
];
declare const AGENDA_SCOPES: readonly [
	"today",
	"week",
	"nextWeek",
	"twoWeeks",
	"month",
	"next30Days"
];
export type ItemType = (typeof ITEM_TYPES)[number];
export type Status = (typeof STATUSES)[number];
export type Priority = (typeof PRIORITIES)[number];
export type Cadence = (typeof CADENCES)[number];
export type LinkType = (typeof LINK_TYPES)[number];
export type SyncState = (typeof SYNC_STATES)[number];
type AgendaScope = (typeof AGENDA_SCOPES)[number];
declare const LinkShape: z.ZodObject<{
	type: z.ZodEnum<{
		url: "url";
		item: "item";
		file: "file";
		folder: "folder";
		outlook: "outlook";
		note: "note";
	}>;
	target: z.ZodString;
	label: z.ZodOptional<z.ZodString>;
	addedAt: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
declare const AttachmentShape: z.ZodObject<{
	path: z.ZodString;
	title: z.ZodOptional<z.ZodString>;
	bytes: z.ZodOptional<z.ZodNumber>;
	addedAt: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
declare const CommentShape: z.ZodObject<{
	author: z.ZodDefault<z.ZodString>;
	at: z.ZodString;
	body: z.ZodString;
}, z.core.$strip>;
declare const ItemFrontmatterShape: z.ZodObject<{
	id: z.ZodGUID;
	key: z.ZodString;
	project: z.ZodString;
	type: z.ZodEnum<{
		epic: "epic";
		story: "story";
		task: "task";
		bug: "bug";
		subtask: "subtask";
	}>;
	summary: z.ZodString;
	status: z.ZodDefault<z.ZodEnum<{
		done: "done";
		disregard: "disregard";
		todo: "todo";
		in_progress: "in_progress";
		in_review: "in_review";
		blocked: "blocked";
	}>>;
	priority: z.ZodDefault<z.ZodEnum<{
		highest: "highest";
		high: "high";
		medium: "medium";
		low: "low";
		lowest: "lowest";
	}>>;
	parent: z.ZodOptional<z.ZodString>;
	category: z.ZodOptional<z.ZodString>;
	labels: z.ZodDefault<z.ZodArray<z.ZodString>>;
	components: z.ZodDefault<z.ZodArray<z.ZodString>>;
	assignee: z.ZodOptional<z.ZodString>;
	reporter: z.ZodOptional<z.ZodString>;
	startDate: z.ZodOptional<z.ZodString>;
	dueDate: z.ZodOptional<z.ZodString>;
	estimate: z.ZodOptional<z.ZodType<number, number, z.core.$ZodTypeInternals<number, number>>>;
	cadence: z.ZodDefault<z.ZodEnum<{
		daily: "daily";
		weekly: "weekly";
		monthly: "monthly";
		quarterly: "quarterly";
		none: "none";
	}>>;
	completions: z.ZodDefault<z.ZodArray<z.ZodString>>;
	rank: z.ZodOptional<z.ZodNumber>;
	dependsOn: z.ZodPreprocess<z.ZodDefault<z.ZodArray<z.ZodString>>, unknown>;
	links: z.ZodDefault<z.ZodArray<z.ZodObject<{
		type: z.ZodEnum<{
			url: "url";
			item: "item";
			file: "file";
			folder: "folder";
			outlook: "outlook";
			note: "note";
		}>;
		target: z.ZodString;
		label: z.ZodOptional<z.ZodString>;
		addedAt: z.ZodOptional<z.ZodString>;
	}, z.core.$strip>>>;
	attachments: z.ZodDefault<z.ZodArray<z.ZodObject<{
		path: z.ZodString;
		title: z.ZodOptional<z.ZodString>;
		bytes: z.ZodOptional<z.ZodNumber>;
		addedAt: z.ZodOptional<z.ZodString>;
	}, z.core.$strip>>>;
	comments: z.ZodDefault<z.ZodArray<z.ZodObject<{
		author: z.ZodDefault<z.ZodString>;
		at: z.ZodString;
		body: z.ZodString;
	}, z.core.$strip>>>;
	sync: z.ZodDefault<z.ZodObject<{
		jiraKey: z.ZodOptional<z.ZodString>;
		jiraId: z.ZodOptional<z.ZodString>;
		lastPushedAt: z.ZodOptional<z.ZodString>;
		contentHash: z.ZodOptional<z.ZodString>;
		state: z.ZodDefault<z.ZodEnum<{
			never: "never";
			pending: "pending";
			pushed: "pushed";
			drifted: "drifted";
		}>>;
	}, z.core.$strip>>;
	created: z.ZodString;
	updated: z.ZodString;
}, z.core.$strip>;
type ItemFrontmatter = z.infer<typeof ItemFrontmatterShape>;
/** An item is its frontmatter plus the markdown body, which is the description. */
export type Item = ItemFrontmatter & {
	description: string;
};
/**
 * One entry of an item's `links`, `attachments` or `comments`, by name, so a
 * consumer need not spell `Item["links"][number]`. The known field lists, as
 * for `ItemFrontmatter`: no index signature for the fields passthrough keeps.
 */
export type Link = z.infer<typeof LinkShape>;
export type Attachment = z.infer<typeof AttachmentShape>;
export type Comment = z.infer<typeof CommentShape>;
declare const ProjectShape: z.ZodObject<{
	key: z.ZodString;
	name: z.ZodString;
	category: z.ZodOptional<z.ZodString>;
	lead: z.ZodOptional<z.ZodString>;
	startDate: z.ZodOptional<z.ZodString>;
	dueDate: z.ZodOptional<z.ZodString>;
	status: z.ZodDefault<z.ZodEnum<{
		active: "active";
		on_hold: "on_hold";
		complete: "complete";
		archived: "archived";
	}>>;
	rank: z.ZodOptional<z.ZodNumber>;
	jiraProjectKey: z.ZodOptional<z.ZodString>;
	created: z.ZodString;
	updated: z.ZodString;
}, z.core.$strip>;
type ProjectFrontmatter = z.infer<typeof ProjectShape>;
export type Project = ProjectFrontmatter & {
	description: string;
};
export type ScratchNote = {
	id: string;
	created: string;
	text: string;
};
declare const CreateItemInput: z.ZodObject<{
	project: z.ZodString;
	type: z.ZodDefault<z.ZodEnum<{
		epic: "epic";
		story: "story";
		task: "task";
		bug: "bug";
		subtask: "subtask";
	}>>;
	summary: z.ZodString;
	description: z.ZodDefault<z.ZodString>;
	status: z.ZodOptional<z.ZodEnum<{
		done: "done";
		disregard: "disregard";
		todo: "todo";
		in_progress: "in_progress";
		in_review: "in_review";
		blocked: "blocked";
	}>>;
	priority: z.ZodOptional<z.ZodEnum<{
		highest: "highest";
		high: "high";
		medium: "medium";
		low: "low";
		lowest: "lowest";
	}>>;
	parent: z.ZodOptional<z.ZodString>;
	category: z.ZodOptional<z.ZodString>;
	labels: z.ZodOptional<z.ZodArray<z.ZodString>>;
	components: z.ZodOptional<z.ZodArray<z.ZodString>>;
	assignee: z.ZodOptional<z.ZodString>;
	reporter: z.ZodOptional<z.ZodString>;
	startDate: z.ZodOptional<z.ZodString>;
	dueDate: z.ZodOptional<z.ZodString>;
	estimate: z.ZodOptional<z.ZodType<number, number, z.core.$ZodTypeInternals<number, number>>>;
	cadence: z.ZodOptional<z.ZodEnum<{
		daily: "daily";
		weekly: "weekly";
		monthly: "monthly";
		quarterly: "quarterly";
		none: "none";
	}>>;
	dependsOn: z.ZodOptional<z.ZodArray<z.ZodString>>;
	links: z.ZodOptional<z.ZodArray<z.ZodObject<{
		type: z.ZodEnum<{
			url: "url";
			item: "item";
			file: "file";
			folder: "folder";
			outlook: "outlook";
			note: "note";
		}>;
		target: z.ZodString;
		label: z.ZodOptional<z.ZodString>;
		addedAt: z.ZodOptional<z.ZodString>;
	}, z.core.$strict>>>;
}, z.core.$strict>;
type CreateItemInput = z.infer<typeof CreateItemInput>;
declare const ItemFilter: z.ZodObject<{
	project: z.ZodOptional<z.ZodString>;
	type: z.ZodOptional<z.ZodEnum<{
		epic: "epic";
		story: "story";
		task: "task";
		bug: "bug";
		subtask: "subtask";
	}>>;
	status: z.ZodOptional<z.ZodUnion<readonly [
		z.ZodEnum<{
			done: "done";
			disregard: "disregard";
			todo: "todo";
			in_progress: "in_progress";
			in_review: "in_review";
			blocked: "blocked";
		}>,
		z.ZodArray<z.ZodEnum<{
			done: "done";
			disregard: "disregard";
			todo: "todo";
			in_progress: "in_progress";
			in_review: "in_review";
			blocked: "blocked";
		}>>
	]>>;
	priority: z.ZodOptional<z.ZodEnum<{
		highest: "highest";
		high: "high";
		medium: "medium";
		low: "low";
		lowest: "lowest";
	}>>;
	cadence: z.ZodOptional<z.ZodEnum<{
		daily: "daily";
		weekly: "weekly";
		monthly: "monthly";
		quarterly: "quarterly";
		none: "none";
	}>>;
	category: z.ZodOptional<z.ZodString>;
	label: z.ZodOptional<z.ZodString>;
	assignee: z.ZodOptional<z.ZodString>;
	reporter: z.ZodOptional<z.ZodString>;
	parent: z.ZodOptional<z.ZodString>;
	dueBefore: z.ZodOptional<z.ZodString>;
	dueAfter: z.ZodOptional<z.ZodString>;
	startBefore: z.ZodOptional<z.ZodString>;
	startAfter: z.ZodOptional<z.ZodString>;
	open: z.ZodOptional<z.ZodBoolean>;
	ready: z.ZodOptional<z.ZodBoolean>;
	text: z.ZodOptional<z.ZodString>;
	linkTarget: z.ZodOptional<z.ZodString>;
	linkTargets: z.ZodOptional<z.ZodArray<z.ZodString>>;
	linkLabel: z.ZodOptional<z.ZodString>;
	linkMatch: z.ZodDefault<z.ZodEnum<{
		exact: "exact";
		substring: "substring";
	}>>;
	sort: z.ZodDefault<z.ZodEnum<{
		rank: "rank";
		work: "work";
	}>>;
	limit: z.ZodDefault<z.ZodNumber>;
	offset: z.ZodDefault<z.ZodNumber>;
}, z.core.$strict>;
type ItemFilter = z.infer<typeof ItemFilter>;
interface VaultOptions {
	/** Auto-commit every write to git, giving you free undo and an audit trail. */
	git?: boolean;
	/**
	 * Absolute paths whose contents must never be copied into the vault —
	 * OneDrive and SharePoint sync folders, whose whole point is that the
	 * document has exactly one version.
	 *
	 * Empty by default, so the CLI and MCP server behave exactly as before
	 * unless something configures this. Finding these roots is Windows-shaped
	 * and per-user, so the desktop main process discovers them and passes them
	 * in rather than the core going looking.
	 */
	syncedRoots?: string[];
}
interface LoadResult {
	items: number;
	projects: number;
	/** Files that could not be read or parsed, and a folder that could not be listed. */
	errors: string[];
	notices: string[];
}
interface AgendaBand {
	label: string;
	from: string;
	to: string;
}
interface AgendaSection {
	/**
	 * What the section is, kept separate from the window it covers. "due" is
	 * dated work landing inside the window; "recurring" is cadence work that has
	 * no date and simply comes round again. Interleaving the two reads as though
	 * the recurring items were also due, which they are not.
	 */
	kind: "overdue" | "due" | "recurring";
	scope: AgendaScope;
	from?: string;
	to?: string;
	/**
	 * Present on `due` only, and only for the scopes long enough to need it.
	 * Absent everywhere else, so a consumer that ignores this reads exactly the
	 * agenda it read before bands existed.
	 *
	 * Not on `recurring`: those items are listed because a cadence comes round
	 * inside the window, and most carry no due date at all, so there is nothing
	 * to band them by. Not on `overdue` either — it is anchored to "before the
	 * reference date" rather than to the window, and subdividing "late" by how
	 * late buries the oldest item at the bottom.
	 */
	bands?: AgendaBand[];
	items: Item[];
}
interface DeleteResult {
	key: string;
	/** Where the markdown went, relative to the vault root. */
	trashedTo: string;
	/** Where the attachment folder went, if the item had one. */
	attachmentsTrashedTo?: string;
	/** Items that linked to this one and now have a dangling link. */
	danglingBacklinks: string[];
}
interface DeleteProjectResult {
	key: string;
	trashedTo: string;
	/** Items trashed alongside it, each restorable on its own. */
	items: DeleteResult[];
	/**
	 * Item files that could not be read and that nothing ties to a project, each
	 * with the reason. Any of them may have belonged to this one. At most ten,
	 * then "and N more". Set only when there are any.
	 */
	passedOver?: string[];
}
interface MoveProjectResult {
	/** Every key that changed, old to new. */
	rekeyed: Array<{
		from: string;
		to: string;
	}>;
	/** Set when the moved item's parent stayed behind and the link was dropped. */
	parentDropped?: string;
	/**
	 * Item files that could not be read and may name an old key, each with the
	 * reason. A reference in one was not updated. At most ten, then "and N
	 * more". Set only when there are any.
	 */
	passedOver?: string[];
}
interface BulkUpdateResult {
	updated: Item[];
	skipped: Array<{
		key: string;
		reason: string;
	}>;
}
interface TrashEntry {
	/** Filename inside .trash — pass this to restoreItem. */
	file: string;
	key: string;
	trashedAt: string;
	summary?: string;
	hasAttachments: boolean;
}
interface ScratchTrashEntry {
	/** Filename inside .trash/scratch — pass this to restoreScratch. */
	file: string;
	id: string;
	trashedAt: string;
	/** The note's first line, when the file still parses. */
	preview?: string;
}
interface RemoveScratchResult {
	id: string;
	/** What restoreScratch takes to put it back. */
	file: string;
	/** Where the note went, relative to the vault root. */
	trashedTo: string;
}
interface GitStatus {
	/** Whether auto-commit was requested when the vault was opened. */
	enabled: boolean;
	gitAvailable: boolean;
	isRepo: boolean;
	/**
	 * Root of the repo the vault sits in, which is not necessarily the vault
	 * itself — a vault kept inside a larger notes repo commits into that one.
	 */
	repoRoot?: string;
	/** True when that repo ignores the vault, so writes are committed nowhere. */
	ignored: boolean;
	lastCommit?: {
		hash: string;
		subject: string;
		at: string;
	};
	/** Why the most recent auto-commit did not happen, if it didn't. */
	lastError?: string;
	/** True only if a write right now would actually be committed. */
	healthy: boolean;
}
interface TurnOnHistoryOptions {
	/**
	 * Written as repo-local config, never global: the app has no business
	 * changing who the user is in every other repository on the machine.
	 */
	identity?: {
		name: string;
		email: string;
	};
	/**
	 * Go ahead and start a repo of the vault's own inside an outer repo that
	 * ignores it. Never the default. That nesting may be exactly what the user
	 * wants, but it should be chosen, not come about as a side effect of a click.
	 */
	allowNested?: boolean;
}
type TurnOnHistoryResult = {
	outcome: "no-git";
} | {
	outcome: "nested";
	repoRoot: string;
} | {
	outcome: "needs-identity";
} | {
	outcome: "done";
	commit: {
		hash: string;
		subject: string;
	};
};
interface HistoryQuery {
	/**
	 * One item's own changes, back to its creation. It is followed by its `id`
	 * through key changes, the trash and restores, and a move of the vault's
	 * folder inside its repository. An item it was copied from is not listed, nor
	 * one that had this key before, with two exceptions. A single commit, on any
	 * merged branch, replaced the one's file with the other's: that reads as an
	 * `id` edited by hand. Or a merge itself edited this item's `id`, or put the
	 * item at a key or folder path that the other one also had. Left out are
	 * changes made on a parallel branch while the other one re-keyed, trashed and
	 * restored, or moved the item (its vault's folder included), once the two are
	 * merged. Mutually exclusive with project.
	 */
	key?: string;
	/** One project's items and its project file. */
	project?: string;
	offset?: number;
	/** Default 25, capped at 100 — this returns a page, not a whole repo. */
	limit?: number;
}
declare class Vault {
	readonly root: string;
	private readonly options;
	private items;
	private projects;
	private itemFiles;
	private loaded;
	private lastResult;
	/**
	 * What `load()` last parsed each file to, by filename, for the next one to
	 * reuse where the file's stat has not changed (load-cache.ts). The objects in
	 * it are the ones in the index, so nothing may change an item in place.
	 */
	private keptItems;
	private keptProjects;
	private lastCommitError?;
	/** Set inside freshWrite, so a nested write knows the lock is already held, and what could not be read under it. */
	private readonly writing;
	/**
	 * Bumped when an outermost freshWrite starts and again when it ends, so a
	 * load() whose read overlapped any part of a write in this process sees it
	 * changed and does not swap what it read over the write's index (TV-84).
	 */
	private writeGeneration;
	/** Outermost freshWrites in flight in this process, waiting on the lock or holding it. */
	private activeWrites;
	/** Resolved when activeWrites drops to 0; load() waits on it. */
	private writesIdle?;
	constructor(root: string, options?: VaultOptions);
	get itemsDir(): string;
	get projectsDir(): string;
	get attachmentsDir(): string;
	private get countersPath();
	itemPath(key: string): string;
	projectPath(key: string): string;
	attachmentDir(key: string): string;
	get trashDir(): string;
	/**
	 * Items and projects are trashed into separate folders. A project trashed
	 * alongside items would produce `.trash/ACME-2026-07-25T...md`, which reads as
	 * item key "ACME-2026" to anything parsing those filenames.
	 */
	get itemTrashDir(): string;
	get projectTrashDir(): string;
	get scratchDir(): string;
	get scratchTrashDir(): string;
	private scratchPath;
	/**
	 * Absolute path for a stored attachment. Accepts either separator, so
	 * attachments written by an older build — or on another OS — still resolve.
	 */
	resolveAttachment(storedPath: string): string;
	static init(root: string, options?: VaultOptions): Promise<Vault>;
	static open(root: string, options?: VaultOptions): Promise<Vault>;
	/**
	 * Rebuilds the in-memory index from disk. Cheap enough to call on any file change.
	 *
	 * It lists both folders and stats every file, and reads the ones that are
	 * new or whose stat has changed since the last load (TV-105). load-cache.ts
	 * has the rules, which fall back to reading wherever a stat proves nothing.
	 * `full` reads every file whatever its stat says, for a refresh the user
	 * asked for. A load inside a write reads every file too.
	 *
	 * A folder that exists and cannot be listed is reported in `errors`, and the
	 * index keeps what it had from it. Emptying it would tell every caller that
	 * the items had been deleted.
	 *
	 * Built into fresh maps and swapped in at the end, rather than clearing the
	 * live ones first. Clearing up front left the vault genuinely empty across
	 * every `await` in the read below, and a `load()` triggered by the file
	 * watcher runs interleaved with whatever else is in flight — so a multi-step
	 * write such as attaching four dropped files at once would hit a `getItem`
	 * that threw "No item with key ...", losing the rest of the batch. Swapping
	 * at the end means there is no window in which the index is wrong: it is the
	 * old contents, then the new ones.
	 *
	 * Nor does it swap over a write in this process (TV-84). freshWrite re-reads
	 * what it is about to change under the write lock and puts that in the
	 * index, and a load whose read began before then, and ended while the write
	 * was still running, would put the older copy back under it: a re-key
	 * awaits allocateKey before rekeyItems walks the index, and would walk the
	 * stale one. So a load first waits for this process's writes to finish, and
	 * if one started or ended while it was reading, it reads again. A load that
	 * keeps losing that race stops retrying after a few reads: it waits for the
	 * writes to finish, swaps in its last read, and then reads again from disk,
	 * under the write lock, every entry a write replaced while that read ran
	 * (rereadReplaced). Writes only ever put new objects in the maps, so an
	 * entry that is no longer the object it was when the read began is one a
	 * write touched. Neither the read's copy of such an entry nor the write's
	 * is sure to be the newer, since another process may have written it in
	 * between; the file under the lock is. Every other entry, including one
	 * another process changed, comes from the read. So the index left behind
	 * is never staler than a plain read would leave it. A load inside a write
	 * (which holds the lock) swaps at once, since waiting there would wait on
	 * itself.
	 */
	load(options?: {
		full?: boolean;
	}): Promise<LoadResult>;
	/** What the most recent `load()` returned, for a caller that was handed an open vault. */
	get lastLoad(): LoadResult;
	/**
	 * load()'s last attempt: the entries a write in this process replaced while
	 * the read ran, read again from disk under the write lock (TV-84). The read
	 * may hold an older copy of them than the write did, or a newer one, if
	 * another process wrote the same item after the write ended and before the
	 * read reached its file. Under the lock neither this process's writes nor
	 * another process's (on 0.12 or later, which takes the lock) can change
	 * them, so what is on disk then is the answer.
	 * Items are re-read by key; projects, which are few, all at once.
	 *
	 * If the lock cannot be had (the wait for it runs out, or the root is
	 * read-only), the read stays as it was swapped in: what a plain
	 * load() would leave, and the next load() reads them again. That is returned
	 * as a notice for load() to pass on, since the caller may have waited 30 s
	 * for it. A wait that ran out does not say why: one process may have held the
	 * lock throughout, or several in turn, so the notice does not either.
	 * Only those two failures are taken this way (TV-90): freshWrite
	 * reports the lock timeout as a VaultError, and a permission error can only
	 * be the lock's mkdir, since the reads inside report theirs or skip the
	 * file. Anything else is a bug or a broken vault, and load() rejects with it.
	 */
	private rereadReplaced;
	/** Resolves once no write in this process is waiting on the lock or holding it. */
	private writesSettled;
	/**
	 * Swapped in synchronously, so no `await` falls between it and a caller's
	 * next step. A folder that could not be listed leaves its half as it was.
	 */
	private swapIndex;
	/**
	 * Every item and project on disk.
	 *
	 * `from` is where a file whose stat has not changed comes from. `"disk"`, the
	 * default, reads every file and is what everything under the write lock uses:
	 * a write must not start from what an earlier load saw, however sure the stat
	 * is. Only `load()` passes the others, which keep what they read for the next
	 * load: `"changed"` reuses what the last one kept, and `"disk, keeping"` does
	 * not.
	 *
	 * `projectsOnly` skips the items folder, for a write that reads no item
	 * (freshWrite "projects").
	 */
	private readIndex;
	/** One folder's files into `into`, by key, with its errors and notices added to `read`. */
	private collect;
	/**
	 * Run one read-modify-write of existing items under the vault's write lock,
	 * on copies of them read from disk just now (TV-79).
	 *
	 * Every item write builds the whole item from the copy in `this.items` and
	 * writes all of it back. That copy is as old as this process's last
	 * `load()`: the MCP server reloads before each call, but a load goes through
	 * every file in the vault, which leaves time for another process to write
	 * one of them after it was looked at.
	 * The write then put back the old values of every field it did not mean to
	 * touch. That is how a comment on SA-436 undid a claim made 0.3s earlier.
	 *
	 * So the items a write is about to change are re-read from their files after
	 * the lock is taken, and the lock is held until the write and its commit are
	 * done. Another process running this build cannot write in between, so a
	 * change to one field never reverts a change to another. Two writes to the
	 * same field still both land, in turn, and the later one is what stays.
	 *
	 * `keys` may instead be a function that lists them once the lock is held,
	 * for a write whose set of items is itself something another process can
	 * change (`moveItem` may have to rank any item of a project, including one
	 * created a moment ago).
	 *
	 * Two more forms cover the writes that read more than a known set of items
	 * (TV-80). `"all"` re-reads the whole index, items and projects, as `load()`
	 * does: for re-keying, deleting, restoring and hiding, which read a subtree,
	 * backlinks or a project's open work and rewrite whatever references it.
	 * `"projects"` re-reads only the project files, for a write that touches
	 * projects and reads no item (update, unhide, reorder, restore a project).
	 * Both refuse the write if a folder they need cannot be listed, since the
	 * index would then be older than the lock, or empty.
	 * An empty list takes the lock and re-reads nothing, for the scratch pad,
	 * whose writes read their note from disk already and need only to not
	 * interleave with each other.
	 *
	 * An item whose own file is there but cannot be read, or declares another
	 * key, keeps the copy the index had, and is noted in the WriteScope (TV-127).
	 * That copy may be older than the file, so it is good enough to read (a
	 * neighbour's rank, a link's target) and never to write: `itemToWrite`
	 * refuses, and `writeAndIndex` does if a caller forgot to ask.
	 *
	 * Re-entrant within one call chain (transition calls updateItem, addComment
	 * calls addComments), so an inner write runs inside the outer one's lock
	 * rather than waiting on it forever. Two unrelated calls in one process are
	 * separate chains and take turns like two processes.
	 */
	private freshWrite;
	private writeStarted;
	private writeEnded;
	/**
	 * Every item `moveItem` can read or write for `key`: the item, the named
	 * neighbours (checked to be in its project), and every item of its project,
	 * since `planRanking` reads all their ranks and may have to rank any of them.
	 * Listed under the lock, so an item another process created there a moment
	 * ago is included.
	 *
	 * A project's items are its `<PROJECT>-<n>.md` files, because a key is
	 * issued from its project and re-keyed when the item moves (`rekeyItems`).
	 * The items the index already places in the project are added too, so a
	 * hand edit that broke that rule leaves nothing out that the index would
	 * have used. Reading only these, not the whole vault, keeps the lock held
	 * for a project's worth of files rather than every file in the vault.
	 */
	private projectItemKeys;
	/**
	 * The current file of each key, or `null` for one that is no longer on disk
	 * (deleted or re-keyed by another process), or an `UnreadFile` for one that
	 * is there and cannot be opened, will not parse, or declares another key. A
	 * file that another program holds open for a moment is tried again first.
	 */
	private readItemFiles;
	/**
	 * `getItem` for an item this write is about to replace. Refuses when its file
	 * could not be read under the lock, since the index then has an older copy,
	 * or none, and writing it would lose what is in the file (TV-127).
	 */
	private itemToWrite;
	/** The lines of the files, of those `keys` name, that this write could not read. */
	private unreadAmong;
	/** Why `key` is missing from the index although it has a file, if that is so. */
	private unreadLine;
	private assertLoaded;
	getItem(key: string): Item;
	hasItem(key: string): boolean;
	getProject(key: string): Project;
	/**
	 * Projects in manual order where one has been set, alphabetical by key
	 * otherwise. No sort option, because the fallback already covers both: a vault
	 * where nothing has been dragged reads exactly as it did before ranks existed.
	 */
	listProjects(): Project[];
	private nearestKey;
	/**
	 * One page of the items a filter matches, and how many match in all.
	 *
	 * `unmatchedLinkTargets` is there only when `linkTargets` was passed: the
	 * entries that found nothing. It is worked out over every match rather than
	 * the page, so an item on page 2 does not make its link look unmatched. An
	 * entry whose item another filter left out is in it too.
	 */
	listItems(filterInput?: Partial<ItemFilter>): {
		total: number;
		items: Item[];
		unmatchedLinkTargets?: string[];
	};
	/**
	 * Every item a filter matches, in the same order as `listItems` but with no
	 * page size. It filters and sorts once, where reading page after page does
	 * both again for each one (TV-104). The array is the caller's to change.
	 */
	listEveryItem(filterInput?: Partial<Omit<ItemFilter, "limit" | "offset">>): Item[];
	/** What `listItems` and `listEveryItem` share: every match, in order, in a new array. */
	private sortedMatches;
	/** Direct children of an item — stories under an epic, subtasks under a task. */
	children(key: string): Item[];
	/**
	 * Items that link to this one, or name it in `dependsOn`, so the UI can
	 * show backlinks. Each item appears once, whichever way it refers here.
	 */
	backlinks(key: string): Item[];
	/** Items whose `dependsOn` names this one: what is waiting on it. */
	dependents(key: string): Item[];
	/**
	 * This item's `dependsOn` keys, each resolved to the item it names, or to
	 * `undefined` for a key that names no item (an older build's re-key, a hand
	 * edit, a trashed item). In the order the list holds them.
	 */
	dependencies(key: string): Array<{
		key: string;
		item: Item | undefined;
	}>;
	/**
	 * Whether an item is ready to start: what `vault_ready` and `vault ready`
	 * list. All of these must hold:
	 *
	 * - it is `todo` and nobody is assigned;
	 * - every `dependsOn` key names an item that is `done` or `disregard`. A key
	 *   naming no item counts as unmet, never as met: an item whose blocker was
	 *   lost should stay out of the ready set until someone looks;
	 * - it is not an umbrella: not an epic, not an item with open children (the
	 *   work is in the children), and not labelled `umbrella` (for a task that
	 *   is one in practice, which neither structural rule catches);
	 * - it is not recurring, since a cadence item is ticked off, not claimed;
	 * - its `startDate`, if any, is not after `today`.
	 */
	isReady(item: Item, today?: string): boolean;
	private readinessContext;
	private readyGiven;
	agenda(scope: AgendaScope, reference?: string): AgendaSection[];
	/**
	 * Validate, write, index, commit. Every item mutation goes through here.
	 *
	 * The validation is the point: writing an item that does not satisfy the
	 * schema produces a file that throws on the next `load()`, so the item
	 * silently disappears from every view and turns up in `load().errors`
	 * instead. Cheaper to reject it here, where there is a caller to tell.
	 */
	private writeAndIndex;
	private persist;
	private writeAndIndexProject;
	private persistProject;
	createProject(input: {
		key: string;
		name: string;
		description?: string;
		category?: string;
		lead?: string;
		startDate?: string;
		dueDate?: string;
		jiraProjectKey?: string;
	}): Promise<Project>;
	/**
	 * The refusal for an exclusive create of a project file, or a restore of a
	 * trashed one (TV-130), that found one already there (TV-87). Under the
	 * write lock the index was just re-read, so a file that parses would normally
	 * have been caught before the write. One that is here anyway failed to parse,
	 * and so appears in no view, or declares another key than its filename, and is
	 * indexed under that one (TV-92), or was written a moment ago by a build that
	 * takes no lock.
	 * "Project OPS already exists" would send the user looking for a project
	 * they cannot find in the first two cases, so those name the file instead.
	 */
	private projectFileTaken;
	createItem(rawInput: unknown): Promise<Item>;
	/**
	 * Everything createItem does except the commit: validate, allocate a key,
	 * claim it by creating the file exclusively, index it. Split out so a caller
	 * that writes more than the item (promoteScratch) can commit the lot once.
	 * The key-collision retry stays in here, around the write alone, because a
	 * retry has to re-allocate before anything else is touched.
	 */
	private writeNewItem;
	/**
	 * Everything a single-item update does short of touching disk: parse the
	 * patch, check the transition and parent are legal, merge, stamp the
	 * in_progress start date and `updated`, and re-validate the whole item.
	 *
	 * Shared by updateItem and updateItems so the bulk path cannot drift from
	 * the single-item one on the start-date stamp, the transition table, or
	 * parent validity — a copy would pass review today and silently stop
	 * stamping startDate the next time that rule changes.
	 */
	private mergeUpdate;
	/**
	 * `rawPatch` is an UpdateItemInput, optionally with `addLabels` and
	 * `removeLabels` (see LabelEdits). Those two are resolved against the item
	 * as it is on disk at the moment of the write (freshWrite re-reads it under
	 * the write lock), so a caller adding one label never has to read the list
	 * first and cannot clobber a label another writer added, even one added
	 * during this call by another process on this build.
	 * Passing them together with `labels` is refused: a replace and an
	 * edit of the same list in one call has no single obvious meaning.
	 */
	updateItem(key: string, rawPatch: unknown): Promise<Item>;
	/**
	 * Turns `addDependsOn`/`removeDependsOn` (see DependsOnEdits) into the
	 * edited `dependsOn` list, by the same rules as applyLabelEdits: resolved
	 * against the item as re-read under the write lock, a no-op add or remove is silent, and a
	 * key in both lists, or either list beside `dependsOn`, is refused.
	 *
	 * The list comes back beside the patch rather than inside it, because the
	 * patch's `dependsOn` is a replacement and every key in it must look like a
	 * key. An edited list carries the entries already on the item as they are,
	 * a malformed one included, so an add is not refused for an entry it did
	 * not touch. mergeUpdate then checks only what was added (checkDependsOn).
	 */
	private applyDependsOnEdits;
	/**
	 * Turns `addLabels`/`removeLabels` into the plain `labels` array
	 * mergeUpdate expects, and returns any other patch untouched. Adding a
	 * label the item already has, or removing one it does not, is a silent
	 * no-op, as in the bulk path. A label named in both lists is refused rather
	 * than resolved by an order the caller cannot see.
	 */
	private applyLabelEdits;
	/**
	 * Apply one patch to many items as a single unit: validate every candidate
	 * before writing any of them, then write and commit once for the batch.
	 *
	 * Two passes rather than one because there is no rollback — writeFileAtomic
	 * is atomic per file only, and a throw partway through a loop would leave
	 * the earlier files written with no way back. Building every candidate in
	 * memory first means nothing touches disk until the whole set is known to
	 * be acceptable.
	 */
	updateItems(keys: string[], rawPatch: unknown): Promise<BulkUpdateResult>;
	/**
	 * Add a different set of `dependsOn` keys to each of several items, written
	 * and committed once for the lot. For `vault deps import-links`, which moves
	 * a vault's dependency links onto the field in one commit.
	 *
	 * Each item goes through mergeUpdate, so the usual checks apply: a missing
	 * key, the item itself, an ancestor and a cycle are refused. Each refused
	 * item is skipped with its reason, and the rest are still written. Keys an
	 * item already holds are left alone, so running the same additions twice
	 * changes nothing the second time and writes nothing at all.
	 *
	 * Every accepted item is indexed before the next is checked, so the cycle
	 * check sees the earlier additions in the same batch: A gaining B and B
	 * gaining A in one call cannot both get through, as they would if each were
	 * checked only against what is on disk.
	 */
	addDependencies(additions: ReadonlyArray<{
		key: string;
		add: readonly string[];
	}>, message: string): Promise<BulkUpdateResult>;
	transition(key: string, status: Status): Promise<Item>;
	/**
	 * Take a `todo` item for `agent`: set the assignee and move it to
	 * `in_progress` (startDate is stamped by mergeUpdate's usual rule) in one
	 * write and one commit.
	 *
	 * Refused when someone else holds the item, naming the holder, and when the
	 * item is not `todo`, naming its status. A `todo` item already assigned to
	 * this same agent (an orchestrator pre-assigning it) is claimed normally.
	 * Calling again for an item this agent already holds in `in_progress` is
	 * a success that writes nothing and reports `alreadyHeld`, so a worker that
	 * crashed between its claim and its own check can simply claim again.
	 *
	 * The check runs on the item as re-read from disk under the vault's write
	 * lock (freshWrite), so of two processes on this build claiming the same
	 * item at once, the second is refused. A process on an older build takes
	 * no lock, and against one of those the later write still wins. Readiness
	 * (open blocked-by links) is not checked here.
	 */
	claim(key: string, agent: string): Promise<{
		item: Item;
		alreadyHeld: boolean;
	}>;
	/**
	 * Record that a recurring item was done for the period containing `on`.
	 *
	 * Deliberately not a status change. `done` means "this item is finished and
	 * should stop appearing", which is right when you abandon a habit and wrong
	 * when you perform one — so a tick leaves `status` untouched and appends to
	 * the item's own history instead. The agenda then hides the item until its
	 * cadence comes round again (see `isSettledForWindow`).
	 *
	 * Idempotent: ticking twice on the same date is a no-op rather than an error,
	 * because a double-click on the UI's ✓ should not be a failure state.
	 *
	 * The commit message names the completion rather than reusing `updateItem`'s
	 * generic `Update ${key}`, so the history stays greppable even though the
	 * frontmatter is already the authoritative record.
	 */
	tickItem(key: string, on?: string): Promise<Item>;
	/**
	 * Remove one recorded completion. A ✓ with no undo is a trap, and a mis-tick
	 * otherwise has to be fixed by hand-editing the file.
	 *
	 * Unlike `tickItem` this does not require a cadence: clearing an item's
	 * cadence should not strand the completions it already accumulated.
	 */
	untickItem(key: string, on?: string): Promise<Item>;
	addComment(key: string, body: string, author?: string): Promise<Item>;
	/**
	 * One comment on many items, written and committed once (TV-16). A release
	 * that comments on every item it shipped used to take one call and one
	 * commit per item.
	 *
	 * All or nothing, unlike updateItems' skip-and-report. A comment cannot be
	 * removed, so a call that partly landed and is then retried would leave
	 * duplicates on the items that took the first time. Every key is checked
	 * before anything is written, and one error lists every unknown key.
	 * Repeated keys are folded, keeping the first occurrence's place, so a key
	 * named twice gets one comment.
	 */
	addComments(keys: string[], body: string, author?: string): Promise<Item[]>;
	addLink(key: string, link: {
		type: string;
		target: string;
		label?: string;
	}): Promise<Item>;
	/**
	 * `addLink`, reporting whether a link was actually stored. A link is
	 * identified by `(type, target, label)`, so one item can be both
	 * `discovered-from` and `blocked-by` the same item (TV-14). Only an exact
	 * repeat is a no-op, and `added: false` says so rather than letting the
	 * caller read success into it. A missing label and an empty one are the same
	 * label.
	 */
	addLinkIfNew(key: string, link: {
		type: string;
		target: string;
		label?: string;
	}): Promise<{
		item: Item;
		added: boolean;
	}>;
	/**
	 * Add several links to one item in one write and one commit (TV-16), and
	 * report per link whether it was stored.
	 *
	 * Identity is `(type, target, label)` as in TV-14, with a missing and an
	 * empty label the same. An exact repeat of a link already on the item, or of
	 * one earlier in the same batch, is skipped rather than stored twice.
	 *
	 * All or nothing: every `item` target is checked before anything is written,
	 * and one error names every missing one. If nothing is new, nothing is
	 * written.
	 */
	addLinks(key: string, links: Array<{
		type: string;
		target: string;
		label?: string;
	}>): Promise<{
		item: Item;
		results: Array<{
			type: string;
			target: string;
			label?: string;
			added: boolean;
		}>;
	}>;
	/**
	 * Remove the one link named by `target`, `type` and `label`. Links are
	 * identified by `(type, target, label)`, and a label of `""` names the
	 * unlabelled link. Leaving `type` or `label` out widens the match to every
	 * type or every label on that target.
	 *
	 * When the arguments match exactly one link, that link goes. When they match
	 * more than one, this refuses, lists what matched, and removes nothing,
	 * rather than guessing or taking them all (TV-35). It used to take them all
	 * when `type` was left out; nothing in the repo calls it that way since the
	 * desktop ✕ started passing the clicked row's full identity (TV-20).
	 *
	 * With both `type` and `label` given, several matches can only be exact
	 * duplicates of one identity, left by a hand edit (say one entry with no
	 * label and one with `label: ""`). There is no way to tell those apart, so
	 * all of them go.
	 */
	removeLink(key: string, target: string, type?: Item["links"][number]["type"], label?: string): Promise<Item>;
	/**
	 * Change one link's label where it stands (TV-12). A remove and an add would
	 * build a fresh entry: a new `addedAt`, the end of the list, and none of the
	 * fields a newer build put on it (kept since TV-11). This spreads the stored
	 * entry instead, so all three survive and only the label changes.
	 *
	 * The link is picked by `type` and `target`, narrowed by `label` (its current
	 * label; `""` names the unlabelled one). With `label` left out and more than
	 * one link matching, this refuses and lists the labels, as `removeLink` does.
	 *
	 * `newLabel: ""` removes the label key rather than storing an empty string,
	 * so the result reads like a link added without one. A `newLabel` another
	 * link with the same type and target already carries is refused, since two
	 * entries would then share one identity. A `newLabel` equal to the current
	 * label writes nothing and reports `changed: false`.
	 *
	 * Drift needs no code here: `persist` runs `markDriftIfChanged`, and every
	 * link's label is in the pushable hash.
	 */
	relabelLink(key: string, link: {
		type: Item["links"][number]["type"];
		target: string;
		label?: string;
		newLabel: string;
	}): Promise<{
		item: Item;
		changed: boolean;
	}>;
	/**
	 * Attach a file. `copy: true` brings it into the vault (good for small
	 * documents you want versioned); `copy: false` records a pointer to where it
	 * already lives (good for a 200MB video or a file on a network share).
	 *
	 * Copying out of a synced folder is refused rather than quietly downgraded —
	 * see the check below for why the honest failure lives here and the smooth
	 * gesture lives in the caller.
	 */
	addAttachment(key: string, sourcePath: string, opts?: {
		copy?: boolean;
		title?: string;
	}): Promise<Item>;
	/**
	 * Records the outcome of a Jira push so drift detection has a baseline.
	 *
	 * Every known sync field is set here, so a `jiraId` not passed is dropped as
	 * before. The stored block is spread first only so that a field a newer build
	 * added to it survives an older build's push (TV-11).
	 */
	markPushed(key: string, jiraKey: string, jiraId?: string): Promise<Item>;
	/**
	 * Place an item manually: after one neighbour, before another, or between two
	 * when a card is dropped in the middle of a column. Pass neither to send it to
	 * the end of its project.
	 *
	 * `after` and `before` are list positions — the item after another has the
	 * higher rank. Naming one side is enough: "before X" means *immediately*
	 * before X. Two that are in the wrong order are refused. Next to an item that
	 * is closed when this one is open, or the other way round, it takes its place
	 * when its status changes to match (see `planRanking`).
	 *
	 * Writes the moved item, and any other the new place cannot be had without:
	 * `planRanking` says which. Those get a rank and keep their `updated`.
	 * Refused, with nothing written, if the file of one of them cannot be read.
	 * One that is only passed over does not stop the move (TV-127).
	 */
	moveItem(key: string, position?: {
		after?: string;
		before?: string;
	}): Promise<Item>;
	/**
	 * Move an item to `.trash/` instead of unlinking it.
	 *
	 * Recovery deliberately does not depend on git: the file is still on disk and
	 * `restoreItem` puts it back, so undo works even when auto-commit is off or
	 * the vault was never `git init`ed. Refuses to orphan children unless
	 * `cascade` is set — a dangling parent is invisible in every view and only
	 * surfaces when `doctor` runs.
	 */
	deleteItem(key: string, opts?: {
		cascade?: boolean;
	}): Promise<DeleteResult[]>;
	/** Everything beneath an item, breadth-first. */
	descendants(key: string): Item[];
	private trashOne;
	listTrash(): Promise<TrashEntry[]>;
	/** Put a trashed item back where it came from. */
	restoreItem(file: string): Promise<Item>;
	/**
	 * Create `scratch/` if it is missing. Vaults made before the pad have no such
	 * folder, and the desktop calls this before pointing its file watcher there.
	 */
	ensureScratchDir(): Promise<void>;
	/**
	 * Every note, newest first. A file that will not parse is skipped and named in
	 * `errors`, never thrown, so one hand-edited note cannot hide the rest.
	 */
	listScratch(): Promise<{
		notes: ScratchNote[];
		errors: string[];
	}>;
	/**
	 * Add a note. The text is kept as written, apart from leading blank lines and
	 * trailing whitespace; leading indentation on the first line survives, which
	 * matters for a pasted YAML or Python snippet.
	 */
	addScratch(rawText: string): Promise<ScratchNote>;
	/**
	 * Replace a note's text, keeping its id, its `created` and its place in the
	 * list. The text is cleaned and limited exactly as an add's is.
	 *
	 * Only the body is rewritten. The frontmatter is carried over as written, so a
	 * field from a newer version survives an edit from an older one.
	 *
	 * Committed as `Edit scratch note`, once per call: the caller saves when the
	 * person is done, not per keystroke. An edit cannot skip the commit, since
	 * `commit()` stages everything and the change would land in the next one.
	 * Saving unchanged text writes and commits nothing.
	 *
	 * Runs under the write lock, as remove, restore and promote do, so on this
	 * build a note cannot be removed between the read and the write (TV-80).
	 * Against an older writer that takes no lock it still can, and the note
	 * comes back with the new text: a duplicate of what is in the trash, never
	 * a lost edit.
	 */
	updateScratch(id: string, rawText: string): Promise<ScratchNote>;
	/** Move a note to `.trash/scratch/`. Recoverable with restoreScratch. */
	removeScratch(id: string): Promise<RemoveScratchResult>;
	/**
	 * Turn a note into an item in one commit: write the item, trash the note
	 * (unless `keep`), then commit once, as `Promote scratch note to <KEY>`.
	 *
	 * The order is the guarantee. The item is written first, so a crash or a
	 * failure between the two steps leaves a duplicate — the note and the item
	 * both — never a lost note. A create that fails validation throws before
	 * anything is written, and the note is untouched. The note goes to the trash
	 * rather than being deleted, so a promote can be walked back by hand: delete
	 * the item, restore the note.
	 *
	 * A note that vanishes after the item is written (the other process removed
	 * it in the gap) is not an error: the item exists and the note is gone, which
	 * is the state a promote asks for.
	 */
	promoteScratch(id: string, rawInput: unknown, opts?: {
		keep?: boolean;
	}): Promise<Item>;
	/** Rename a note into `.trash/scratch/`. Undefined when there was no such note. */
	private trashScratchFile;
	listTrashedScratch(): Promise<ScratchTrashEntry[]>;
	/** Put a trashed note back, unchanged, under its original id. */
	restoreScratch(file: string): Promise<ScratchNote>;
	updateProject(key: string, rawPatch: unknown): Promise<Project>;
	/**
	 * Take a project out of the desktop app's sidebar without trashing it.
	 *
	 * Encoded as `status: "archived"` — the one ProjectSchema value nothing else
	 * in the codebase reads — so there is no new field, no migration, and the
	 * state round-trips through the project tools the CLI and MCP server already
	 * have. The desktop app is the only thing that acts on it; `listProjects`
	 * stays unfiltered, because filtering there would make hidden projects vanish
	 * from an external Claude's view of the vault as well, and hiding is a
	 * decision about one window, not about the data.
	 *
	 * Refuses while the project still holds live work, and names it. Same
	 * reasoning as deleteProject's refusal: hiding a project pulls its items out
	 * of every view in the app, and open work that disappears silently is how a
	 * commitment gets forgotten. Closed items — done or disregarded, both of them —
	 * are precisely what you want out of sight, so they are no obstacle.
	 */
	hideProject(key: string): Promise<Project>;
	/**
	 * Put a hidden project back in the sidebar. No preconditions — nothing about
	 * being hidden can make unhiding the unsafe direction.
	 *
	 * It comes back `active` even if it was `on_hold` or `complete` before it was
	 * hidden, because `status` is the only place that value lived and hiding
	 * overwrote it. That is what "effectively reactivating" costs, and nothing in
	 * the app sets either of those two today.
	 */
	unhideProject(key: string): Promise<Project>;
	/**
	 * Reorder the project list by hand — the sidebar order, not the items inside.
	 *
	 * Same shape as moveItem: positions are list positions, and naming one side is
	 * enough, because "before X" means immediately before X. Distinct from
	 * moveItemsToProject, which moves work between projects.
	 */
	moveProject(key: string, position?: {
		after?: string;
		before?: string;
	}): Promise<Project>;
	/** Respace every project rank to multiples of RANK_GAP, preserving order. */
	private renumberProjects;
	/**
	 * Change a project's key, re-keying every item in it.
	 *
	 * This is the one operation that breaks the "keys are issued once" rule, so it
	 * is deliberately explicit rather than a side effect of an update. Item numbers
	 * are preserved — ACME-42 becomes NEW-42 — and every `id` stays put, so
	 * identity survives even though the human-facing key does not. Anything
	 * outside the vault that quoted the old key (an email, a Jira issue) will not
	 * be updated; `sync.jiraKey` is left alone because that one is Jira's.
	 *
	 * The old key's high-water mark stays under it as well as going to the new
	 * one, so a project created under the old key later starts after the numbers
	 * this one used, and a quoted ACME-42 never comes to name another item
	 * (TV-118). The exception is a rename onto a key whose later numbers another
	 * project used: item numbers are preserved, so it can use those keys again.
	 *
	 * Refused, before anything is written, while `.counters.json` cannot be read,
	 * since writing it back would lose every other project's mark, and while
	 * `items/` has a file that belongs to the project and does not read as one of
	 * the items being re-keyed (TV-101). `onPassedOver` is given the unreadable
	 * files that do not stop the rename but may name an old key, as in
	 * `MoveProjectResult.passedOver`. It is called after the rename, and only
	 * when there are any.
	 */
	renameProject(oldKey: string, newKey: string, opts?: {
		onPassedOver?: (files: string[]) => void;
	}): Promise<Project>;
	/**
	 * Throw if `items/` has a file that belongs to the project but does not read
	 * as one of its items, or not as the only copy of one (TV-101, TV-119). The
	 * index does not have such a file, or has its key from another one, so a
	 * rename or a delete would leave it under a project that no longer exists, or
	 * act on one file with what another says.
	 *
	 * A file belongs to the project if its name, its `key` or its `project` says
	 * so, in any case. Returned are the unreadable files that none of those ties
	 * to it, for the caller to name.
	 *
	 * It goes by what the read under the lock found in each file, so only the
	 * files that failed then are read again. The folder is listed again, for a
	 * file that has appeared since. One changed since is caught as it is replaced
	 * or removed (`rekeyItems`).
	 */
	private assertNoFileLeftBehind;
	/**
	 * The same check for moving `subtree`, whose first item is the one asked for
	 * (TV-119). Throws if a file could be a child of an item that moves, or is a
	 * second file for one, and returns the other unreadable files.
	 *
	 * A file that fails only the schema shows its parent, and stops the move only
	 * if that is one of the items. For one that shows no frontmatter the parent
	 * is unknown. It stops the move when its name or what can be read of it puts
	 * it in a project the items come from. A child may be in another project, but
	 * refusing for every broken file in the vault would stop moves that have
	 * nothing to do with it, so those are returned to be named.
	 */
	private assertNoChildLeftBehind;
	/**
	 * Throw if updating the references to `keys` would write over a file that is
	 * not the one the index read, or would miss a reference in a healthy file
	 * (TV-119). Otherwise returns those of `unread` that may name one of them.
	 *
	 * An item loaded from `Copy of OPS-1.md` is written to OPS-1.md, so a file
	 * there that could not be read would lose its text to the copy's.
	 */
	private assertReferencesWritable;
	/** The files that declare `key` but are not its own. `acme-2.md` is ACME-2's if no other file declares it. */
	private straysOf;
	/** The files the read under the lock could not read, with what can be told about each now. */
	private unreadItems;
	/**
	 * Move an item, and everything beneath it, into another project.
	 *
	 * Jira calls this Move, and like Jira it issues fresh keys in the target: a
	 * key belongs to a project, so ACME-5 cannot stay ACME-5 once it lives in OPS.
	 * The subtree moves together, because an epic without its stories is rarely
	 * what anyone means.
	 *
	 * Refused, before anything is written, while a file that cannot be read could
	 * be part of that subtree (TV-119).
	 */
	moveItemsToProject(key: string, targetProject: string, opts?: {
		parent?: string | null;
	}): Promise<MoveProjectResult>;
	/**
	 * Trash a project. Its items are trashed alongside it but as separate entries,
	 * so they can be restored one at a time. Refused, with `cascade` or without,
	 * while the project has an item file that cannot be read (TV-119).
	 */
	deleteProject(key: string, opts?: {
		cascade?: boolean;
	}): Promise<DeleteProjectResult>;
	listTrashedProjects(): Promise<TrashEntry[]>;
	/**
	 * Restore a trashed project. Its items stay in the trash — restore them
	 * individually, so a project can come back without everything that was in it.
	 */
	restoreProject(file: string): Promise<Project>;
	/** How many ancestors an item has. Used to trash children before parents. */
	private depthOf;
	/**
	 * Run a write that changes many files so that it either finishes or leaves
	 * the vault as it was, files and index both (TV-92). `fn` logs each file
	 * change in `undo`. If it throws, they are taken back and the error is passed
	 * on. Nothing has been committed by then, since callers commit afterwards.
	 *
	 * Undoing can itself fail, most likely where the first failure came from:
	 * another program holding a file open on Windows. The rest is still undone,
	 * and the error names each path that was not and what that means. By what
	 * could not be undone, this is left:
	 *
	 * - The old project file: the whole rename stands. Nothing more is undone,
	 *   since the items would go back to a project that does not exist. The new
	 *   project is complete, but the counter is still the old key's, so numbers
	 *   of items deleted earlier can be handed out again under the new key.
	 * - An item's old file: the item stays under its new key, with its attachment
	 *   folder and, in a rename, the new project file. Everything else is back
	 *   under its old key, so references between that item and the others name
	 *   keys that no longer exist, in both directions.
	 * - An item's new file: the item is there twice, and the new copy, which can
	 *   be deleted, names attachments and items by keys that are gone. A rename
	 *   keeps the new project file for it. If the attachment folder could not be
	 *   moved back either, it is the item's only one and has to be moved back
	 *   first, since deleting the new copy takes the folder with it.
	 * - An attachment folder: the item is back under its old key, but its files
	 *   are in the folder named after the new one.
	 * - An item that refers to a re-keyed one: it still names the new key.
	 *
	 * The same is left, and named, by a file that was edited after `fn` wrote or
	 * removed it, since undoing would lose the edit. Only for the old project
	 * file is the rest still undone, as there is a project for the items then.
	 *
	 * No item or attachment is lost in any of these. The index is read again
	 * from disk, so it shows what is there. The next write in the vault commits
	 * whatever was left.
	 *
	 * A process killed partway undoes nothing. `rekeyItems` removes old files
	 * only after every new one is written, so that leaves duplicates at worst.
	 */
	private allOrNothing;
	/**
	 * Rewrite item keys and every reference to them, in one pass.
	 *
	 * Shared by renameProject and moveItemsToProject, which both have to fix the
	 * same five things: the item's own key and project, its filename, its
	 * attachment folder plus the paths recorded inside it, and every `parent`,
	 * item-link and `dependsOn` key elsewhere in the vault that pointed at the
	 * old key.
	 *
	 * `overrides` are keyed by the OLD key and applied as the item is rewritten —
	 * needed because some changes cannot be made before or after. Clearing a
	 * subtask's parent in a separate write would fail validation on its own.
	 *
	 * Every file change goes in `undo`, and the caller runs this inside
	 * `allOrNothing`, which takes them back if any step here throws.
	 */
	private rekeyItems;
	/**
	 * Whether writes are actually being committed.
	 *
	 * `commit()` is intentionally non-fatal, which means a vault that was never
	 * `git init`ed accepts every write and silently keeps no history — the one
	 * failure mode that loses work. This is what the UI shows so "I have undo" is
	 * something you can check rather than assume.
	 */
	gitStatus(): Promise<GitStatus>;
	/**
	 * Set git up for this vault and prove that a commit lands.
	 *
	 * The order is the point of this method:
	 *
	 * 1. **Identity before `git init`.** Without a `user.name` and `user.email`,
	 *    `git add` succeeds and `git commit` fails. `commit()` swallows that by
	 *    design, so every write would land with none of them committed. Checking
	 *    afterwards would leave a repo that has no way to commit. When identity
	 *    is missing, this returns `needs-identity` so the caller can ask for two
	 *    fields, rather than failing.
	 * 2. **`.gitattributes` before the first `git add`.** Otherwise Windows
	 *    stages CRLF while the vault writes LF, every file reads as wholly
	 *    modified, and the stable frontmatter ordering the diffs depend on is
	 *    lost. It is only written when absent, never over one the user wrote.
	 * 3. **Verify by doing it.** `healthy` only turns false after a commit has
	 *    already failed, so a fresh repo looks healthy whether or not a commit
	 *    can land. The initial commit is `--allow-empty` so that the same proof
	 *    works for a repo that exists, has nothing to stage, and was failing to
	 *    commit. It is read back from `git log` before `done` is returned.
	 */
	turnOnHistory(options?: TurnOnHistoryOptions): Promise<TurnOnHistoryResult>;
	/**
	 * Whether git would sign a commit made here, as configured at any level.
	 * Strict on purpose: some git builds invent `user@host` when nothing is set,
	 * and a history signed that way is not one anybody chose.
	 */
	private hasGitIdentity;
	/**
	 * A page of vault commits, newest first, with their patches read back into
	 * vault terms by history.ts.
	 *
	 * The subjects this writes are deliberately terse (`Update OPS-5`, `Update 2
	 * items`), so a list of them would say nothing. All the meaning is in the
	 * diff, which is why this fetches patches rather than just a log.
	 *
	 * Throws a VaultError when the log cannot be read. An empty page is an answer:
	 * `noHistory` on it says when there is no history to read at all.
	 */
	history(query?: HistoryQuery): Promise<HistoryPage>;
	/**
	 * Which normal state without a history a failed read was, or undefined for a
	 * real failure. Only the texts known here count, so that whatever else git
	 * says, now or in a later version, is never taken for an empty history.
	 *
	 * Goes by what the failed run printed, which `readGit` keeps in English. git
	 * exits 128 for these and for a damaged repository alike. Throws when a
	 * closer look finds the failure, or fails itself.
	 */
	private whyNoHistory;
	/**
	 * Throws when the current branch has had commits. git says "does not have any
	 * commits yet" about a branch whose ref is lost too, but the log it keeps of
	 * a branch's changes is another file, and is still there. A branch that is
	 * new has none, also when others have commits.
	 */
	private assertBranchIsNew;
	/** Why a history read failed, in git's words where it gave any. */
	private readGitFailure;
	/**
	 * One item's page: find its commits, then read the patches of the page only.
	 *
	 * Not `git log --follow`, which cannot do this. It follows copies as well as
	 * renames, so it lists a similar item's changes; it counts every commit in
	 * the vault for `--skip`, so pages repeat; and it loses an item whose re-key
	 * rewrote more than half the file (TV-112).
	 */
	private itemHistory;
	/**
	 * The commits that changed one item, newest first, until there are `want` of
	 * them or the item starts.
	 *
	 * Takes a `git log` of the item's path for each path it has had. Where that
	 * path was added, the item either starts or came from a file the same commit
	 * deleted, and the `id` in the two files says which. The `id` is the one
	 * field that survives a re-key, and the vault gives every item its own.
	 *
	 * There is no limit on this but `want`: each path adds at least one commit
	 * to the list and costs two git runs, plus one for every ID_BATCH item files
	 * deleted in the commit that moved it. One more finds the file as it is now.
	 *
	 * It throws when any git run fails. A short list would say that the item
	 * starts where the reading stopped.
	 */
	private itemCommits;
	/**
	 * The commits that changed the file at one path, newest first, at least
	 * `want` of them if there are that many, without those of another item that
	 * had the same path. Two branches that each create an item can give both the
	 * same key, and after a merge the log of that path holds both.
	 *
	 * `own` is set on a commit whose file holds an `id` known to be the item's.
	 *
	 * `tip` is the file's blob where the log starts. Not given for the first
	 * path, where it is looked up, and stays undefined for a key that is not live.
	 */
	private itemLog;
	/** The `id` in each of these item files, undefined where none can be read. */
	private itemIds;
	/**
	 * The item files, live or in the trash, that one commit added or deleted, the
	 * likeliest other end of a move from or to `path` first.
	 *
	 * From the whole repository, those in the same vault folder first. The folder
	 * itself can move, and then an item's file goes from one to the other.
	 */
	private itemFilesIn;
	/** The first of `candidates` holding the same `id` as the item file `blob`. */
	private sameItem;
	/** The patches of these commits, in this order, each with the item's file only. */
	private readItemPatches;
	/** Run `git log --patch` with these arguments, for `parseGitLog` to read. */
	private readPatches;
	/**
	 * Run one git command that only reads, and return what it printed. Throws
	 * git's own error when it fails: `history()` decides what that means, so that
	 * several runs behind one page cannot fail in different ways.
	 */
	private readGit;
	private assertParentValid;
	/**
	 * Checks a `dependsOn` list about to be written and returns it with
	 * duplicates folded. `selfKey` is undefined for an item not created yet,
	 * whose cycle check waits for its key (assertNoDependencyCycle).
	 *
	 * Only keys not already in `previous` are checked for existence and
	 * cycles, so a key an older build left dangling does not block every later
	 * edit of the list; doctor reports it instead. When `checkAllAncestors` is
	 * set (the parent is changing), every key is checked against the new
	 * ancestors, not just the added ones.
	 *
	 * Refused, so nothing is written:
	 * - a key naming no item in the vault (any project: SA can wait on TV);
	 * - the item's own key;
	 * - one of its ancestors. The ancestor cannot close until this item does,
	 *   so this item could never become ready;
	 * - a key whose own dependencies lead back here. The error names the path.
	 */
	private checkDependsOn;
	/** The chain of parents above `parent`, `parent` itself included. */
	private ancestorChain;
	/**
	 * Refuses putting `key` under `newParent` when an item beneath `key` waits
	 * on one of the ancestors the move gives it: that ancestor cannot close
	 * until the descendant does, so the descendant could never become ready.
	 * `key`'s own list is checked by checkDependsOn; this covers its subtree,
	 * whose parents do not change but whose ancestors do.
	 */
	private assertNoDescendantWaitsOnAncestor;
	/**
	 * Items that depend on one of their own ancestors, which can never close
	 * first, so the item is never ready. A write refuses this, but a hand edit
	 * or an older build's re-parent can leave one on disk. For `vault doctor`.
	 */
	dependenciesOnAncestors(): {
		key: string;
		ancestor: string;
	}[];
	/**
	 * Refuses when any of `added` already leads back to `selfKey` through the
	 * `dependsOn` lists on disk, naming the loop, e.g. "TV-5 -> TV-4 -> TV-5".
	 * Walking from the added keys is enough: a loop through `selfKey` has to
	 * leave it by one of its own dependencies, and the ones it already had did
	 * not lead back (or that loop is already on disk, for doctor to report).
	 */
	private assertNoDependencyCycle;
	/**
	 * A path of `dependsOn` steps from `from` to `to`, both ends included, or
	 * undefined when there is none. Iterative, so a long chain cannot overflow
	 * the stack, and each key is visited once, so a loop already on disk ends
	 * the walk rather than hanging it.
	 */
	private dependencyPath;
	/**
	 * Dependency loops already on disk, each as a path that starts and ends on
	 * the same key. A write never makes one (checkDependsOn), but a hand edit,
	 * or two builds writing at once, can. For `vault doctor`. Each loop is
	 * reported once, from its smallest key.
	 */
	dependencyCycles(): string[][];
	private assertTransitionAllowed;
	/**
	 * `exclusive` is for a key that has just been allocated: the write then
	 * refuses to replace a file that is already there, which is what turns a lost
	 * race for a key into a retry rather than an overwritten item.
	 */
	private writeItem;
	/** `exclusive` refuses to replace a file already there, as for `writeItem`. */
	private writeProject;
	/**
	 * Allocates the next key for a project. Takes the max of the stored counter
	 * and the highest key on disk so a deleted item never has its key reused —
	 * important once keys have been referenced in Jira or in an email.
	 */
	private readCounters;
	/**
	 * The counters, or a `VaultError` starting with `refused` if the file is there
	 * but does not hold them. For a caller that writes the whole file back, where
	 * taking an unread one for empty would lose the other projects' marks. A file
	 * another program holds for a moment is waited for. A mark too large to be
	 * exact is accepted, since a create after a hand-made key can store one.
	 */
	private readCountersOrRefuse;
	private writeCounters;
	/**
	 * `above` is a floor for a retry. A key lost to another process is known to
	 * be taken even though neither this process's index nor `.counters.json`
	 * necessarily says so yet, so the next attempt has to start past it.
	 */
	private allocateKey;
	/**
	 * Record that `next` has been handed out, so a later delete cannot free it.
	 *
	 * Since `createItem` claims its key by creating the item file exclusively,
	 * this counter is no longer what stops two processes sharing a key. What it
	 * still does is keep a deleted item's key from being reissued. So it is
	 * written with more care than an item and allowed to fail more quietly:
	 *
	 * - **Merged, not replaced.** It is re-read just before each write and only
	 *   ever moves up. Two processes that read the same old value no longer write
	 *   the counter backwards.
	 * - **Retried longer than `writeFileAtomic` retries.** Concurrent renames onto
	 *   one file fail with `EPERM` on Windows while another holds the target.
	 *   Twelve creates at once exhausted the usual three attempts. The jitter is
	 *   so that contenders stop retrying in lockstep.
	 * - **Never fatal.** If every attempt fails, the item is still created. The
	 *   cost is a narrow chance that this one key is reissued after its item is
	 *   deleted, and only if no other create in the project advances the counter
	 *   first. Failing the create would lose the user's input to save a
	 *   bookkeeping file.
	 */
	private advanceCounter;
	/**
	 * Commit a file the vault keeps but does not write itself — `jira-map.yaml`,
	 * written by `writeJiraMap` — so a change made in Settings → Jira lands in
	 * history like every other write, and can be taken back the same way.
	 * Best-effort, exactly as the vault's own commits are.
	 */
	commitChange(message: string): Promise<void>;
	/**
	 * Best-effort git commit. Never throws — version history is a bonus, not a
	 * dependency — but the reason for a failure is kept so `gitStatus()` can
	 * report it. Silently doing nothing is the failure that loses work.
	 */
	private commit;
}
/**
 * What an agent needs at the start of a session, collected in one read (TV-6).
 *
 * The agent vault's protocol used to open every session with two to four
 * calls: list the items in flight, fetch the one assigned to you for its last
 * HANDOFF comment, then ask for the ready set. This does all of that at once
 * and writes nothing. Claiming stays a separate, deliberate call.
 *
 * It lives here rather than inside the MCP server so it can be tested without
 * a stdio session, and so another surface (a CLI command, say) can reuse it.
 */
/** How an item's assignee matched the name the caller gave. */
export type AgentMatch = "exact" | "role";
export interface HeldItem {
	item: Item;
	match: AgentMatch;
	/** The latest HANDOFF comment, or null when the item has none. */
	handoff: Comment | null;
	/**
	 * Comments written after that handoff (every comment when there is none).
	 * A review, a `PLAN: approved` or a note relayed from the user lands here,
	 * and the count is the cue to read the whole item before resuming.
	 */
	commentsAfterHandoff: number;
}
/**
 * An open item in another project that asks the primed project to review it
 * (TV-42), by carrying the label `review-by:<PROJECT>`.
 */
export interface ReviewRequest {
	item: Item;
	/**
	 * The item's latest comment, from any author, or null when it has none.
	 * When its author is the reviewer's cross-project signature
	 * (`orchestrator@TV`, say), the request has been answered and waits on the
	 * requester to clear the label.
	 */
	lastComment: Comment | null;
}
export interface SessionStart {
	held: HeldItem[];
	ready: {
		total: number;
		items: Item[];
	};
	needsUser: Item[];
	/** Open items in other projects labelled `review-by:<project>`, in work order. */
	reviewRequests: ReviewRequest[];
	friction: {
		open: number;
		unreadable: number;
	};
}
export interface SessionStartOptions {
	project: string;
	agent: string;
	/** Filters the ready set only. A list matches any of its categories. */
	category?: string | string[];
	/** Rows of the ready set to return. `ready.total` always counts all of them. */
	readyLimit?: number;
}
/**
 * One key in an item's `dependsOn`, resolved: the item it names, by status
 * and summary, or `missing: true` for a key that names no item (an older
 * build's re-key, a hand edit, a trashed item), which counts as unmet.
 */
export type DependencyRow = {
	key: string;
	status: Status;
	summary: string;
} | {
	key: string;
	missing: true;
};
/** What an item waits on, and what waits on it. */
export interface ItemDependencies {
	/** One row per `dependsOn` key, in the order the list holds them. */
	dependencies: DependencyRow[];
	/** Keys of the items whose `dependsOn` names this one, in work order. */
	dependents: string[];
}
declare const JiraMapSchema: z.ZodObject<{
	jiraProjectKey: z.ZodString;
	baseUrl: z.ZodOptional<z.ZodString>;
	issueTypes: z.ZodObject<{
		epic: z.ZodDefault<z.ZodString>;
		story: z.ZodDefault<z.ZodString>;
		task: z.ZodDefault<z.ZodString>;
		bug: z.ZodDefault<z.ZodString>;
		subtask: z.ZodDefault<z.ZodString>;
	}, z.core.$strip>;
	priorities: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodString>>;
	fields: z.ZodDefault<z.ZodObject<{
		startDate: z.ZodOptional<z.ZodString>;
		estimate: z.ZodOptional<z.ZodString>;
		epicLink: z.ZodOptional<z.ZodString>;
		category: z.ZodDefault<z.ZodString>;
	}, z.core.$strip>>;
	auth: z.ZodDefault<z.ZodEnum<{
		site: "site";
		scoped: "scoped";
	}>>;
	cloudId: z.ZodOptional<z.ZodString>;
	people: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodObject<{
		accountId: z.ZodString;
		displayName: z.ZodOptional<z.ZodString>;
	}, z.core.$strict>>>;
	extraFields: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodObject<{
		name: z.ZodOptional<z.ZodString>;
		mode: z.ZodDefault<z.ZodEnum<{
			always: "always";
			ask: "ask";
		}>>;
		value: z.ZodOptional<z.ZodUnknown>;
		issueTypes: z.ZodOptional<z.ZodArray<z.ZodString>>;
	}, z.core.$strict>>>;
	defaults: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
	statusTransitions: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodString>>;
}, z.core.$strict>;
type JiraMap = z.infer<typeof JiraMapSchema>;
interface JiraMapEdit {
	path: readonly (string | number)[];
	value: unknown;
}
/** What names one link row: the three fields a link is identified by. */
export type LinkRow = Pick<Link, "type" | "target" | "label">;
/**
 * The shapes `VaultService` hands to a UI.
 *
 * This is their one home. The desktop's `src/shared/api.ts` re-exports them
 * type-only rather than restating them (TV-67), so a field added here reaches
 * its renderer too. They are plain data, so they cross Electron's IPC and a
 * VS Code webview's postMessage alike.
 */
export interface ProjectSummary extends Project {
	openItems: number;
	totalItems: number;
	/**
	 * Whether this project is hidden from the sidebar.
	 *
	 * Derived from `status === "archived"`, so a UI never learns the encoding
	 * and never has to remember which of the four status values is
	 * load-bearing. The raw `status` still comes across on the Project fields —
	 * this is the interpretation of it, not a replacement for it.
	 */
	hidden: boolean;
}
/**
 * The whole vault, sent after every read and every mutation.
 *
 * Reconciling per-item deltas would be a bug farm for no gain at this size —
 * `load()` already rebuilds the entire index on any change.
 */
export interface VaultSnapshot {
	root: string;
	/**
	 * Which opening of a vault this is a snapshot of: 1 for the first vault the
	 * service opened, and higher each time it opens one, the same folder again
	 * included. The number belongs to one service, and each new `VaultService`
	 * starts at 1 again. So among snapshots of one service, a lower number than
	 * one already shown is of a vault that has been left (TV-128); a host with
	 * more than one compares which service gave the snapshot first (EMBED.md,
	 * "Opening another vault"). `VaultService` always sets it; it is optional
	 * because an older host did not.
	 */
	opening?: number;
	projects: ProjectSummary[];
	items: Item[];
	/**
	 * Files that failed to parse, items and scratch notes alike. Surfaced in the
	 * UI; otherwise they vanish silently.
	 */
	errors: string[];
	/**
	 * Every scratch note, newest first. On the snapshot rather than behind its own
	 * call because the sidebar shows the newest few and a count on every view.
	 */
	scratch: ScratchNote[];
	git: GitStatus;
	trashCount: number;
	loadedAt: string;
}
/** Agenda sections carry keys, not items, so the payload does not duplicate the snapshot. */
export interface AgendaView {
	kind: AgendaSection["kind"];
	scope: AgendaSection["scope"];
	from?: string;
	to?: string;
	/**
	 * Display subdivisions of a long `due` window, straight from the core,
	 * passed through untouched: which dates count as "this week" depends on
	 * today's date, so the core owns it and the UI draws it.
	 */
	bands?: AgendaSection["bands"];
	keys: string[];
}
/** Re-exported rather than restated, so a scope added in core reaches every UI. */
type AgendaScope$1 = AgendaSection["scope"];
/** What `attachPaths` reports back, beside the item as it now stands. */
export interface AttachPathsResult {
	item: Item;
	/** Files a drop asked to copy that live under a sync root, linked in place instead. */
	linkedInstead: string[];
	/** Blank paths, skipped rather than resolved to the working folder. */
	skippedNoPath: number;
}
/** Everything in the vault that points at an item, or that it points at. */
export interface RelatedItems {
	children: Item[];
	backlinks: Item[];
	/** Each `item` link's target and its status, or null for a key that names nothing. */
	linked: Record<string, Status | null>;
}
export interface VaultServiceOptions {
	/**
	 * Where the service reports the failures it cannot hand back to a caller: a
	 * watcher error, or a reload after a file change that failed. Defaults to
	 * `console.error`. A VS Code host can point it at an output channel.
	 */
	log?: (message: string, err: unknown) => void;
}
/** What `refresh` reports back: core's own answer from `Vault.load()`. */
export type RefreshResult = Awaited<ReturnType<Vault["load"]>>;
/**
 * Owns the single Vault instance, the file watcher, and snapshot production.
 *
 * Host-neutral: it needs Node, `chokidar` and `todo-vault`, and nothing from
 * Electron or VS Code. The desktop's main process and an editor's extension
 * host both run it, and their UIs only ever see the plain-object snapshots it
 * produces. A host calls `close()` when it shuts down: it stops the watcher,
 * whose handles keep the process busy and hold folders open on Windows, and
 * waits for the git children of work already started. `stopWatching()` alone
 * only pauses the watcher.
 */
export declare class VaultService extends EventEmitter {
	private vault;
	private watcher;
	private debounce;
	private readonly log;
	/** Set the moment `close()` is called, and never cleared: a closed service stays closed. */
	private closed;
	/** The one shutdown, so every `close()` call returns the same promise. */
	private closing;
	/**
	 * Work running outside the queue that `close()` must still wait for:
	 * `getHistory`'s `git log`, and an `open` or `init` part-way through.
	 */
	private readonly inflight;
	/** How many times a vault has been made the open one. Never goes back. */
	private openings;
	/**
	 * Which opening each vault came from, for `VaultSnapshot.opening`. Kept per
	 * Vault, since a snapshot of one that has been left can still be under way.
	 */
	private readonly openingOf;
	/**
	 * Writes finished, whichever vault they went to. One count and not one per
	 * folder, because a folder can be spelled several ways: another letter case,
	 * or a junction to it.
	 */
	private writesDone;
	/** The value `writesDone` had when each vault last read its folder from outside a write of its own. */
	private readonly caughtUpTo;
	/** The end of each vault's last `catchUp`, so that they run one at a time. */
	private readonly catchingUp;
	/** Vaults an `open()` has loaded and not yet answered with, taken over or not. */
	private readonly arriving;
	constructor(options?: VaultServiceOptions);
	/**
	 * Subscribe to the snapshot sent after a change on disk, and get back the
	 * function that unsubscribes. The same event as `on("changed", …)`, typed,
	 * and shaped so an editor host can wrap the return value as a disposable.
	 */
	onChanged(listener: (snapshot: VaultSnapshot) => void): () => void;
	/**
	 * Tail of the serialized work queue. Every write, every reload and every
	 * snapshot joins it, so no two of them are ever in flight at once.
	 *
	 * The vault's in-memory index is shared mutable state, and the watcher fires
	 * on this app's *own* writes: attaching four dropped files runs four writes
	 * and four `git commit`s inside one call, which is long enough for the
	 * debounced reload below to land in the middle of it. That reload re-reads
	 * the item as it was two files ago and puts it back in the index, so the next
	 * file in the batch is written on top of stale state and the ones between are
	 * lost. Serializing is the fix: a reload waits for the batch to finish, by
	 * which point it reads the finished article.
	 */
	private queue;
	/**
	 * Run `fn` once everything already queued has settled.
	 *
	 * The tail swallows rejections so one failed write does not poison every
	 * operation after it — the caller still gets the rejection, via `run`.
	 */
	private serialize;
	get root(): string | undefined;
	get isOpen(): boolean;
	/**
	 * OneDrive/SharePoint sync roots, discovered once at startup and handed to
	 * every Vault this service opens. Empty until `useSyncedRoots` is called, so
	 * a vault opened before discovery finishes simply behaves as it did before.
	 */
	private syncedRoots;
	/** Auto-commit is always on. Deletes go to .trash regardless, but history is free. */
	private get options();
	useSyncedRoots(roots: string[]): void;
	/** Which sync root holds this path, if any — the drop handler asks before copying. */
	syncedRootFor(target: string): string | undefined;
	/**
	 * Open the vault at `root`. Refused once the service is closed, and refused
	 * part-way if `close()` lands while it is opening: it then starts no
	 * watcher, and `close()` waits for it before it resolves.
	 */
	open(root: string): Promise<VaultSnapshot>;
	/** Make a vault at `root` and open it. Refused after `close()`, as `open` is. */
	init(root: string): Promise<VaultSnapshot>;
	private openWith;
	/**
	 * Load `vault` again if a write has finished since it last read its folder
	 * (TV-128). A write queued for a folder's last opening runs on that opening's
	 * Vault, so the next opening of the same folder does not have it. For another
	 * folder the load finds nothing new, and goes by each file's stat.
	 *
	 * One at a time per vault: of two loads at once, the one that read first can
	 * end last and put the older state back.
	 */
	private catchUp;
	/**
	 * Make `vault` the open one, and answer with a snapshot of what its own load
	 * just read, rather than loading again (TV-105). The watcher starts last: its
	 * first scan competes with anything else reading the folder, and at 2,000
	 * items made even a load that read no file take seconds. `checkOnceWatching`
	 * covers what changed in between.
	 *
	 * It starts even if the snapshot fails, as when another program holds
	 * `scratch/` for a moment. The vault is open by then and `snapshot()` may
	 * well work next time, so a host could go on with a vault that never
	 * reported a change.
	 */
	private attach;
	/**
	 * Manual refresh. Reads every file, where `snapshot()` goes by each file's
	 * stat, so that there is always a way to see the disk as it is.
	 */
	reload(): Promise<VaultSnapshot>;
	/**
	 * Bring the in-memory vault up to date with the disk, and nothing more: no
	 * git status and no snapshot (TV-105). It is for a host that checks an item
	 * just before it writes, and then reads the item with `read()`. `snapshot()`
	 * does that too, but runs four `git` commands the check has no use for.
	 *
	 * Queued like a snapshot, so it waits for writes already queued. It sends no
	 * `changed` event. The watcher still sends one for whatever this picked up,
	 * so views fed by `onChanged` are not left behind.
	 *
	 * Resolves to what core's `load()` found: how many items and projects, the
	 * files that would not parse (`errors`), and `notices`.
	 *
	 * Like `snapshot()` and `reload()`, it is for whichever vault is open when
	 * its turn comes, since `read()` afterwards is too.
	 */
	refresh(): Promise<RefreshResult>;
	private requireVault;
	/**
	 * `requireVault` for the public synchronous readers, which refuse once the
	 * service is closed, and for work about to be queued (`onOpenVault`). Work
	 * already accepted uses `requireVault` itself, since it still runs while
	 * `close()` waits for it.
	 */
	private openVault;
	/**
	 * Queue `fn` for the vault that is open now, at the call, and not whichever
	 * is open when its turn comes. `open()` replaces the vault without waiting
	 * for the queue, so work that looked it up late ran in the wrong one: a
	 * comment queued for one vault was written to the next one's item with the
	 * same key (TV-128).
	 *
	 * `async`, so that no vault, or a closed service, rejects rather than throws.
	 */
	private onOpenVault;
	private assertOpen;
	/** Remember `p` until it settles, so `close()` can wait for it. */
	private track;
	/**
	 * Shut the service down, and resolve once nothing it started is still
	 * running (TV-89). In order: no new work is accepted, the watcher is
	 * stopped and its pending reload cancelled, and then it waits for the
	 * queue's tail (every write, reload and snapshot, with their `git` calls)
	 * and for the work that runs outside the queue (`getHistory`'s `git log`,
	 * and an `open` or `init` in flight). Then the vault is dropped, so
	 * `isOpen` is false.
	 *
	 * Work queued before the call still finishes, and its callers get their
	 * results. After it, every method that reads or writes the vault refuses
	 * with a VaultError, the synchronous readers by throwing. Closed is final:
	 * a host that wants another vault makes a new VaultService.
	 *
	 * It never rejects, and every call returns the same promise. A queued
	 * write that hangs (a `git commit` that never exits) holds it up; a host
	 * that wants a limit races it against a timer itself.
	 */
	close(): Promise<void>;
	private shutDown;
	private stopQuietly;
	/**
	 * Watch items/, projects/ and scratch/ so an edit from outside the app — an
	 * external Claude, or Notepad — shows up without a manual refresh. A change
	 * under scratch/ reloads everything, items included: the snapshot is one
	 * object and the item load is a read of a few hundred small files, so a
	 * second, narrower refresh path would be more to keep right than it saves.
	 *
	 * Debounced because a single logical change can produce several events: the
	 * atomic write in the core creates a temp file and renames it, which fires
	 * add plus unlink plus change in quick succession.
	 */
	private startWatching;
	/**
	 * What a host may be showing, for `checkOnceWatching` to compare with: the
	 * last snapshot that went to every listener (or that `open()` returned), and
	 * the last one handed to anyone, `snapshot()` and `reload()` included. Both
	 * count, since a view fed by events has not heard of what one caller of
	 * `snapshot()` was given. Set inside the queue, so they are in step with it.
	 */
	private sentToAll?;
	private lastShown?;
	/**
	 * Read the vault once more when the watcher is ready, and send `changed` if
	 * a host may be showing it otherwise (TV-105).
	 *
	 * Until then the watcher reports nothing: with `ignoreInitial`, a change made
	 * during its first scan is taken for the way things were. That scan took 1.3 s
	 * or more at 600 items and 5 to 13 s at 2,000, on a busy machine, and a change
	 * made meanwhile stayed unseen until the next one. `open()` does not wait for
	 * it, so this looks afterwards.
	 *
	 * Comparing with what `open()` returned would not do. A change that a later
	 * snapshot showed, and that was undone before the watcher was ready, leaves
	 * the disk as `open()` found it and the host showing the change. If no
	 * snapshot has been handed out at all, because the opening one failed, there
	 * is nothing to compare with and this one is sent.
	 *
	 * The git part is compared too. A commit that lands after `open()` asked git
	 * changes no file the watcher looks at.
	 */
	private checkOnceWatching;
	/**
	 * Set while a watcher reload is queued and has not begun reading (TV-105).
	 *
	 * Changes arriving then need no reload of their own, since that one reads
	 * after them. Each used to queue one, and every write waited behind them all.
	 */
	private reloadWaiting;
	/** Reload and send `changed`. At most one of these runs while one more waits. */
	private emitSnapshot;
	/**
	 * Stop the watcher and cancel a pending reload. It does not wait for a
	 * reload already running, or for any other git work: `close()` does. Safe
	 * to call after `close()`, where it does nothing.
	 */
	stopWatching(): Promise<void>;
	/**
	 * The queued entry point. Callers outside this class use this one, so a
	 * snapshot can never be read out of the middle of a half-finished write.
	 *
	 * It is of the vault open when its turn comes, which after an `open()` is
	 * not the one a write before it went to. `root` and `opening` say which.
	 */
	snapshot(): Promise<VaultSnapshot>;
	/** The body of `snapshot`, for callers that already hold the queue slot. */
	private readSnapshot;
	/** A snapshot of `vault` as it is in memory, with `errors` from the load that put it there. */
	private snapshotOf;
	listItems(filter: Record<string, unknown>): {
		total: number;
		items: Item[];
	};
	/**
	 * Agenda sections as item keys rather than items, so the payload does not
	 * repeat what the snapshot already carries.
	 */
	getAgenda(scope: AgendaScope$1): AgendaView[];
	/**
	 * Everything else in the vault that points at this item, or that it points at.
	 *
	 * The `linked` map is the part the UI cannot work out for itself: an
	 * `item` link is a key, and the only list the panel has is the one this
	 * window admits exists. Resolving here means a link into a hidden project
	 * still reports its real status, at the price of this panel showing
	 * relationships across a boundary every other view honours — which is the
	 * bargain `backlinks` already struck, since it does not filter them either.
	 *
	 * `hasItem` rather than a try around `getItem`, in both places: `children`
	 * and `backlinks` return empty for a key that is gone rather than throwing,
	 * and a panel still open on an item deleted a moment ago should keep getting
	 * an answer rather than an error banner on its way out.
	 */
	getRelated(key: string): RelatedItems;
	/**
	 * What an item waits on and what waits on it: the `dependencies` and
	 * `dependents` of the MCP server's `vault_get_item` reply (TV-78), built by
	 * the same core function, so the two cannot drift. `dependencies` has one
	 * row per `dependsOn` key, `{ key, status, summary }`, or `{ key, missing:
	 * true }` for a key that names no item; `dependents` is the keys of the
	 * items whose `dependsOn` names this one, in work order.
	 *
	 * A method of its own rather than more fields on `getRelated`, so an
	 * embedder can feature-detect it with `typeof`, and so the desktop panel's
	 * getRelated payload stays as it is.
	 *
	 * Synchronous and unqueued, like `getRelated`: it reads the in-memory vault
	 * the watcher keeps current, and does not reload. A caller that needs it
	 * current as of now awaits `snapshot()` or `reload()` first. Unlike
	 * `getRelated`, an unknown key throws core's VaultError, as the tool does.
	 * It writes nothing and emits no `changed` event.
	 */
	getDependencies(key: string): ItemDependencies;
	/**
	 * A page of commits. The one read here that deliberately skips `serialize`.
	 *
	 * `git log` reads the object database, which auto-commit only ever appends
	 * to, and touches neither the working tree nor the in-memory index — the two
	 * things the queue exists to protect. Queuing it would make History wait
	 * behind a batch of attachment writes for an answer none of them can change.
	 * `listTrash` is queued for the opposite reason: it reads the working tree,
	 * which a write is part-way through rewriting.
	 *
	 * Unqueued but tracked, so `close()` still waits for its `git log` to exit.
	 *
	 * Rejects with core's VaultError when the log cannot be read. An empty page
	 * is an answer, and `noHistory` on it says when the vault has no history.
	 */
	getHistory(query: HistoryQuery): Promise<HistoryPage>;
	/**
	 * What an agent session needs before it picks work, the same read the MCP
	 * server's `vault_prime` makes (TV-74): the items `agent` holds in
	 * `project`, each with its latest HANDOFF and the count of comments after
	 * it; the ready set; the items labelled `needs-user`; other projects' items
	 * asking this one for a review; and the friction-note count.
	 *
	 * It returns core's objects, not vault_prime's JSON. A tool reply is
	 * trimmed to spare an agent's context (role rows lose the handoff body,
	 * review requests lose the comment body), and a host in-process has no
	 * reason to lose that: every row carries the full `Item` and `Comment`.
	 * The rows, their order, `match`, handoffs and counts are the same.
	 *
	 * Queued, and reloaded inside its slot, unlike `listItems` and `getAgenda`.
	 * vault_prime reloads before it reads, so this does too: the answer is
	 * fresh as of the call even if an MCP server wrote a moment ago. Queuing
	 * keeps it out of the middle of a write batch, and `sessionStart` reads the
	 * scratch folder from the working tree, which a write may be rewriting. It
	 * writes nothing and emits no `changed` event.
	 *
	 * `readyLimit` defaults to 10, as vault_prime's does. Anything that is not
	 * a whole number of 1 or more is a RangeError; there is no upper cap, since
	 * a host may want the whole ready set. An unknown project rejects with
	 * core's error.
	 */
	prime(opts: SessionStartOptions): Promise<SessionStart>;
	/**
	 * Reload before every write, then hand the vault to the caller.
	 *
	 * The MCP server does the same thing for the same reason: an external Claude
	 * may have changed a file since this process last read it, and writing back
	 * stale state would clobber it. Last-write-wins is the accepted trade, but
	 * only over state that was fresh a moment ago.
	 *
	 * It goes to the vault that was open when it was called, even if another has
	 * been opened by the time it runs (see `onOpenVault`). That one may be the
	 * same folder opened again, so before the write settles, the open vault and
	 * any that is about to take over read what it wrote. A `read()` after an
	 * awaited write then has it.
	 */
	private write;
	/**
	 * A read that needs the vault itself rather than a list from it. The Jira
	 * push planner is the one caller: a pushed description resolves its links
	 * and a child's parent through the vault, so it cannot work from items alone.
	 * Synchronous and never writes, so it does not queue behind writes.
	 */
	read<T>(fn: (vault: Vault) => T): T;
	/**
	 * Write `jira-map.yaml` and commit it, as one queued write. It is a file in
	 * the vault like any other, and the commit is a `git add -A`. Unqueued, it
	 * could race an item write's own commit for `index.lock`, or be swept into
	 * that commit under the item's message.
	 *
	 * The edits are built from the map as it is inside the queue, because a
	 * Save removes the extra fields and people it no longer names. Read outside
	 * the queue, a removal could be worked out against a file another write was
	 * about to change. Null means there is no map yet.
	 */
	saveJiraMap(editsFor: (current: JiraMap | null) => readonly JiraMapEdit[]): Promise<JiraMap>;
	/** Record that an item now exists in Jira. Queued like every other write. */
	markPushed(key: string, jiraKey: string, jiraId?: string): Promise<Item>;
	createItem(input: unknown): Promise<Item>;
	updateItem(key: string, patch: unknown): Promise<Item>;
	updateItems(keys: string[], patch: unknown): Promise<BulkUpdateResult>;
	transition(key: string, status: Status): Promise<Item>;
	tick(key: string, on: string | undefined, undo: boolean): Promise<Item>;
	moveItem(key: string, position: {
		after?: string;
		before?: string;
	}): Promise<Item>;
	/**
	 * Append a comment, signed by `author` (TV-75). An agent embedding the host
	 * passes its own name, since PROTOCOL.md has every write carry one; omitted,
	 * the comment is signed core's default `"me"`, which is what the desktop
	 * app does. The author is trimmed, and a blank one or one over 120
	 * characters (an assignee's limit, as core's claim uses) rejects with
	 * nothing written. Core alone would refuse only the empty string, and with
	 * a raw schema error; it would store a whitespace-only or overlong name.
	 */
	addComment(key: string, body: string, author?: string): Promise<Item>;
	addLink(key: string, link: {
		type: string;
		target: string;
		label?: string;
	}): Promise<Item>;
	removeLink(key: string, link: LinkRow): Promise<Item>;
	/**
	 * Change one link's label where it stands, so it keeps its place, its date
	 * and any field a newer build put on it. Core's refusals (a label another
	 * link to the same target already has) travel to the banner unchanged.
	 */
	relabelLink(key: string, link: LinkRow, newLabel: string): Promise<Item>;
	/**
	 * Queued like a write, because it is one: `git add -A` and a commit, racing
	 * an auto-commit from a write in flight, would fight it for `index.lock`.
	 */
	turnOnHistory(options: TurnOnHistoryOptions): Promise<TurnOnHistoryResult>;
	/**
	 * Attach several paths at once, routing each one by what it actually is.
	 *
	 * `downgradeSynced` is the difference between a drop and the file picker.
	 * A drop is a gesture with no dialog behind it, so a file living in OneDrive
	 * is linked in place and the UI says so — failing the whole drop over
	 * something the user could not have known would be hostile. The picker had
	 * an explicit "Copy in" button, so there the core's refusal is the right
	 * answer and travels to the caller unchanged.
	 *
	 * What counts as synced is the list given to `useSyncedRoots`. A host that
	 * never calls it (or passes []) has no synced roots, so a copy is a copy.
	 *
	 * Directories are routed to `folder` links rather than thrown at
	 * `addAttachment`, which only accepts files — before this, dropping a folder
	 * failed the entire drop (gotcha 9).
	 */
	attachPaths(key: string, paths: string[], copy: boolean, downgradeSynced?: boolean): Promise<AttachPathsResult>;
	deleteItem(key: string, cascade: boolean): Promise<DeleteResult[]>;
	restoreItem(file: string): Promise<Item>;
	listTrash(): Promise<TrashEntry[]>;
	/** Read from disk, queued so it never lands in the middle of a write. */
	listScratch(): Promise<{
		notes: ScratchNote[];
		errors: string[];
	}>;
	addScratch(text: string): Promise<ScratchNote>;
	updateScratch(id: string, text: string): Promise<ScratchNote>;
	removeScratch(id: string): Promise<RemoveScratchResult>;
	listTrashedScratch(): Promise<ScratchTrashEntry[]>;
	/** One commit: the item is written, then the note goes to the trash unless `keep`. */
	promoteScratch(id: string, input: CreateItemInput, keep: boolean): Promise<Item>;
	restoreScratch(file: string): Promise<ScratchNote>;
	createProject(input: {
		key: string;
		name: string;
		description?: string;
		category?: string;
		lead?: string;
	}): Promise<Project>;
	updateProject(key: string, patch: unknown): Promise<Project>;
	moveProject(key: string, position: {
		after?: string;
		before?: string;
	}): Promise<Project>;
	hideProject(key: string): Promise<Project>;
	unhideProject(key: string): Promise<Project>;
	itemPath(key: string): string;
	resolveAttachment(stored: string): string;
	/**
	 * Is this directory a vault? Used to decide between opening and offering to
	 * initialise, so a first run on an empty folder is not a dead end.
	 */
	static looksLikeVault(root: string): Promise<boolean>;
	static isEmptyish(root: string): Promise<boolean>;
}

declare namespace JSONSchema$1 {
	export { ArraySchema, BaseSchema, BooleanSchema, IntegerSchema, JSONSchema, NullSchema, NumberSchema, ObjectSchema, Schema, SchemaType, StringSchema, _JSONSchema };
}
declare namespace util {
	export { AnyFunc, AssertEqual, AssertExtends, AssertNotEqual, BIGINT_FORMAT_RANGES, BuiltIn, CONSTANT_CATCH, Class, CleanKey, Constructor, EmptyObject, EmptyToNever, EnumLike, EnumValue, Exactly, Extend, ExtractIndexSignature, Flatten, FromCleanMap, HasLength, HasSize, HashAlgorithm, HashEncoding, HashFormat, IPVersion, Identity, InexactPartial, IsAny, IsProp, JSONType, JWTAlgorithm, KeyOf, Keys, KeysArray, KeysEnum, Literal, LiteralArray, LoosePartial, MakePartial, MakeReadonly, MakeRequired, Mapped, Mask, MaybeAsync, MimeTypes, NUMBER_FORMAT_RANGES, NoNever, NoNeverKeys, NoUndefined, Normalize, Numeric, Omit$1 as Omit, OmitIndexSignature, OmitKeys, ParsedTypes, Prettify, Primitive, PrimitiveArray, PrimitiveSet, PropValues, ProtoOf, SafeParseError, SafeParseResult, SafeParseSuccess, SchemaClass, ShapeGetter, SomeObject, ToCleanMap, ToEnum, TupleItems, Whatever, Widen, Writeable, aborted, allowsEval, assert, assertEqual, assertIs, assertNever, assertNotEqual, assignProp, attachSchema, base64ToUint8Array, base64urlToUint8Array, cached, captureStackTrace, cleanEnum, cleanRegex, clone, cloneDef, codePointLength, constantCatch, createTransparentProxy, defineLazy, defineLazyInternal, derived, esc, escapeRegex, explicitlyAborted, extend, finalizeIssue, floatSafeRemainder, getElementAtPath, getEnumValues, getLengthableOrigin, getParsedType, getSizableOrigin, hexToUint8Array, hide, installLazyProp, isObject, isPlainObject, issue, joinValues, jsonStringifyReplacer, members, merge, mergeDefs, normalizeParams, nullish, numKeys, objectClone, omit, optionalKeys, own, parsedType, partial, pick, prefixIssues, primitiveTypes, promiseAllObject, propertyKeyTypes, randomString, rawShape, required, safeExtend, shallowClone, sizeCaps, slugify, stringifyPrimitive, toZod, uint8ArrayToBase64, uint8ArrayToBase64url, uint8ArrayToHex, unwrapMessage };
}
declare namespace coerce {
	export { ZodCoercedBigInt, ZodCoercedBoolean, ZodCoercedDate, ZodCoercedNumber, ZodCoercedString, bigint$2 as bigint, boolean$2 as boolean, date$3 as date, number$2 as number, string$2 as string };
}
declare namespace schemas {
	export { $DiscriminatedOption, $DiscriminatorValue, $InferEnumInput, $InferEnumOutput, $InferInnerFunctionType, $InferInnerFunctionTypeAsync, $InferObjectInput, $InferObjectOutput, $InferOuterFunctionType, $InferOuterFunctionTypeAsync, $InferTupleInputType, $InferTupleOutputType, $InferUnionInput, $InferUnionOutput, $InferZodRecordInput, $InferZodRecordOutput, $PartsToTemplateLiteral, $ZodAny, $ZodAnyDef, $ZodAnyInternals, $ZodArray, $ZodArrayDef, $ZodArrayInternals, $ZodBase64, $ZodBase64Def, $ZodBase64Internals, $ZodBase64URL, $ZodBase64URLDef, $ZodBase64URLInternals, $ZodBigInt, $ZodBigIntDef, $ZodBigIntFormat, $ZodBigIntFormatDef, $ZodBigIntFormatInternals, $ZodBigIntInternals, $ZodBoolean, $ZodBooleanDef, $ZodBooleanInternals, $ZodCIDRv4, $ZodCIDRv4Def, $ZodCIDRv4Internals, $ZodCIDRv6, $ZodCIDRv6Def, $ZodCIDRv6Internals, $ZodCUID, $ZodCUID2, $ZodCUID2Def, $ZodCUID2Internals, $ZodCUIDDef, $ZodCUIDInternals, $ZodCatch, $ZodCatchCtx, $ZodCatchDef, $ZodCatchInternals, $ZodCodec, $ZodCodecDef, $ZodCodecInternals, $ZodCreditCard, $ZodCreditCardDef, $ZodCreditCardInternals, $ZodCustom, $ZodCustomDef, $ZodCustomInternals, $ZodCustomStringFormat, $ZodCustomStringFormatDef, $ZodCustomStringFormatInternals, $ZodDate, $ZodDateDef, $ZodDateInternals, $ZodDefault, $ZodDefaultDef, $ZodDefaultInternals, $ZodDiscriminatedUnion, $ZodDiscriminatedUnionDef, $ZodDiscriminatedUnionInternals, $ZodE164, $ZodE164Def, $ZodE164Internals, $ZodEmail, $ZodEmailDef, $ZodEmailInternals, $ZodEmoji, $ZodEmojiDef, $ZodEmojiInternals, $ZodEnum, $ZodEnumDef, $ZodEnumInternals, $ZodExactOptional, $ZodExactOptionalDef, $ZodExactOptionalInternals, $ZodFile, $ZodFileDef, $ZodFileInternals, $ZodFunction, $ZodFunctionArgs, $ZodFunctionDef, $ZodFunctionIn, $ZodFunctionInternals, $ZodFunctionOut, $ZodFunctionParams, $ZodGUID, $ZodGUIDDef, $ZodGUIDInternals, $ZodIBAN, $ZodIBANDef, $ZodIBANInternals, $ZodIPv4, $ZodIPv4Def, $ZodIPv4Internals, $ZodIPv6, $ZodIPv6Def, $ZodIPv6Internals, $ZodISODate, $ZodISODateDef, $ZodISODateInternals, $ZodISODateTime, $ZodISODateTimeDef, $ZodISODateTimeInternals, $ZodISODuration, $ZodISODurationDef, $ZodISODurationInternals, $ZodISOTime, $ZodISOTimeDef, $ZodISOTimeInternals, $ZodIntersection, $ZodIntersectionDef, $ZodIntersectionInternals, $ZodJWT, $ZodJWTDef, $ZodJWTInternals, $ZodKSUID, $ZodKSUIDDef, $ZodKSUIDInternals, $ZodLazy, $ZodLazyDef, $ZodLazyInternals, $ZodLiteral, $ZodLiteralDef, $ZodLiteralInternals, $ZodLooseShape, $ZodMAC, $ZodMACDef, $ZodMACInternals, $ZodMap, $ZodMapDef, $ZodMapInternals, $ZodMemoizer, $ZodNaN, $ZodNaNDef, $ZodNaNInternals, $ZodNanoID, $ZodNanoIDDef, $ZodNanoIDInternals, $ZodNever, $ZodNeverDef, $ZodNeverInternals, $ZodNonOptional, $ZodNonOptionalDef, $ZodNonOptionalInternals, $ZodNull, $ZodNullDef, $ZodNullInternals, $ZodNullable, $ZodNullableDef, $ZodNullableInternals, $ZodNumber, $ZodNumberDef, $ZodNumberFormat, $ZodNumberFormatDef, $ZodNumberFormatInternals, $ZodNumberInternals, $ZodObject, $ZodObjectConfig, $ZodObjectDef, $ZodObjectInternals, $ZodObjectJIT, $ZodOptional, $ZodOptionalDef, $ZodOptionalInternals, $ZodPipe, $ZodPipeDef, $ZodPipeInternals, $ZodPrefault, $ZodPrefaultDef, $ZodPrefaultInternals, $ZodPreprocess, $ZodPreprocessDef, $ZodPreprocessInternals, $ZodPromise, $ZodPromiseDef, $ZodPromiseInternals, $ZodReadonly, $ZodReadonlyDef, $ZodReadonlyInternals, $ZodRecord, $ZodRecordDef, $ZodRecordInternals, $ZodRecordKey, $ZodSet, $ZodSetDef, $ZodSetInternals, $ZodShape, $ZodStandardSchema, $ZodString, $ZodStringDef, $ZodStringFormat, $ZodStringFormatDef, $ZodStringFormatInternals, $ZodStringFormatTypes, $ZodStringInternals, $ZodSuccess, $ZodSuccessDef, $ZodSuccessInternals, $ZodSymbol, $ZodSymbolDef, $ZodSymbolInternals, $ZodTemplateLiteral, $ZodTemplateLiteralDef, $ZodTemplateLiteralInternals, $ZodTemplateLiteralPart, $ZodTransform, $ZodTransformDef, $ZodTransformInternals, $ZodTuple, $ZodTupleDef, $ZodTupleInternals, $ZodType, $ZodTypeDef, $ZodTypeInternals, $ZodTypes, $ZodULID, $ZodULIDDef, $ZodULIDInternals, $ZodURL, $ZodURLDef, $ZodURLInternals, $ZodUUID, $ZodUUIDDef, $ZodUUIDInternals, $ZodUndefined, $ZodUndefinedDef, $ZodUndefinedInternals, $ZodUnion, $ZodUnionDef, $ZodUnionInternals, $ZodUnknown, $ZodUnknownDef, $ZodUnknownInternals, $ZodVoid, $ZodVoidDef, $ZodVoidInternals, $ZodXID, $ZodXIDDef, $ZodXIDInternals, $ZodXor, $ZodXorInternals, $catchall, $loose, $partial, $strict, $strip, CheckFn, ConcatenateTupleOfStrings, ConvertPartsToStringTuple, File$1 as File, ParseContext, ParseContextInternal, ParsePayload, SomeType, ToTemplateLiteral, URL_BAD_FORMAT, URL_UNPARSEABLE, _$ZodType, _$ZodTypeInternals, base64Charset, base64urlCharset, canParseURL, clone, getDiscriminatedOption, isValidBase64, isValidBase64URL, isValidCIDRv6, isValidCreditCard, isValidIBAN, isValidIPv6, isValidJWT, mergeValues, parseURLObject, standardProps, stripTabAndNewline, urlHostnameOk, urlProtocolOk, validateURL };
}
declare namespace regexes {
	export { _null as null, _undefined as undefined, anyString, base64, base64url, bigint, boolean, browserEmail, cidrv4, cidrv6, creditCard, cuid, cuid2, currencyCode, date, datetime, domain, duration, e164, email, emoji, extendedDuration, guid, hex, hostname, html5Email, httpProtocol, iban, idnEmail, integer, ipv4, ipv6, ksuid, lowercase, mac, md5_base64, md5_base64url, md5_hex, nanoid, nanoidOfLength, number, rfc5322Email, sha1_base64, sha1_base64url, sha1_hex, sha256_base64, sha256_base64url, sha256_hex, sha384_base64, sha384_base64url, sha384_hex, sha512_base64, sha512_base64url, sha512_hex, string, time, ulid, unicodeEmail, uppercase, uuid, uuid4, uuid6, uuid7, xid };
}
declare namespace locales {
	export { _default as ar, _default$1 as az, _default$10 as el, _default$11 as en, _default$12 as eo, _default$13 as es, _default$14 as fa, _default$15 as fi, _default$16 as fr, _default$17 as frCA, _default$18 as gu, _default$19 as he, _default$2 as be, _default$20 as hi, _default$21 as hr, _default$22 as hu, _default$23 as hy, _default$24 as id, _default$25 as is, _default$26 as it, _default$27 as ja, _default$28 as ka, _default$29 as kh, _default$3 as bg, _default$30 as km, _default$31 as kn, _default$32 as ko, _default$33 as lt, _default$34 as mk, _default$35 as ms, _default$36 as ne, _default$37 as nl, _default$38 as nn, _default$39 as no, _default$4 as bn, _default$40 as ota, _default$41 as ps, _default$42 as pl, _default$43 as pt, _default$44 as ptBR, _default$45 as ro, _default$46 as ru, _default$47 as sk, _default$48 as sl, _default$49 as sv, _default$5 as ca, _default$50 as ta, _default$51 as tg, _default$52 as th, _default$53 as tk, _default$54 as tr, _default$55 as ua, _default$56 as uk, _default$57 as ur, _default$58 as uz, _default$59 as vi, _default$6 as ckb, _default$60 as zhCN, _default$61 as zhTW, _default$62 as yo, _default$7 as cs, _default$8 as da, _default$9 as de };
}
declare namespace schemas$1 {
	export { SafeExtendShape, ZodAny, ZodArray, ZodBase64, ZodBase64URL, ZodBigInt, ZodBigIntFormat, ZodBoolean, ZodCIDRv4, ZodCIDRv6, ZodCUID, ZodCUID2, ZodCatch, ZodCodec, ZodCreditCard, ZodCustom, ZodCustomStringFormat, ZodDate, ZodDefault, ZodDiscriminatedUnion, ZodE164, ZodEmail, ZodEmoji, ZodEnum, ZodExactOptional, ZodFile, ZodFloat32, ZodFloat64, ZodFunction, ZodGUID, ZodIBAN, ZodIPv4, ZodIPv6, ZodISODate, ZodISODateTime, ZodISODuration, ZodISOTime, ZodInstanceOf, ZodInt, ZodInt32, ZodInt64, ZodIntersection, ZodJSONSchema, ZodJSONSchemaInternals, ZodJWT, ZodKSUID, ZodLazy, ZodLiteral, ZodMAC, ZodMap, ZodNaN, ZodNanoID, ZodNever, ZodNonOptional, ZodNull, ZodNullable, ZodNumber, ZodNumberFormat, ZodObject, ZodOptional, ZodPipe, ZodPrefault, ZodPreprocess, ZodPromise, ZodReadonly, ZodRecord, ZodSet, ZodStandardSchemaWithJSON$1 as ZodStandardSchemaWithJSON, ZodString, ZodStringFormat, ZodSuccess, ZodSymbol, ZodTemplateLiteral, ZodTransform, ZodTuple, ZodType, ZodUInt32, ZodUInt64, ZodULID, ZodURL, ZodUUID, ZodUndefined, ZodUnion, ZodUnknown, ZodVoid, ZodXID, ZodXor, _ZodBigInt, _ZodBoolean, _ZodDate, _ZodNumber, _ZodString, _ZodType, _catch$1 as catch, _default$64 as _default, _enum$1 as enum, _function, _function as function, _instanceof as instanceof, _null$2 as null, _undefined$2 as undefined, _void$1 as void, any, array, base64$1 as base64, base64url$1 as base64url, bigint$1 as bigint, boolean$1 as boolean, check, cidrv4$1 as cidrv4, cidrv6$1 as cidrv6, codec, creditCard$1 as creditCard, cuid$1 as cuid, cuid2$1 as cuid2, currencyCode$1 as currencyCode, custom, date$1 as date, describe$1 as describe, discriminatedUnion, e164$1 as e164, email$1 as email, emoji$1 as emoji, exactOptional, file, float32, float64, guid$1 as guid, hash, hex$1 as hex, hostname$1 as hostname, httpUrl, iban$1 as iban, int, int32, int64, intersection, invertCodec, ipv4$1 as ipv4, ipv6$1 as ipv6, json, jwt, keyof, ksuid$1 as ksuid, lazy, literal, looseObject, looseRecord, mac$1 as mac, map, meta$1 as meta, nan, nanoid$1 as nanoid, nativeEnum, never, nonoptional, nullable, nullish$1 as nullish, number$1 as number, object, optional, partialRecord, pipe, prefault, preprocess, promise, readonly, record, refine, set, strictObject, string$1 as string, stringFormat, stringbool, success, superRefine, symbol, templateLiteral, transform, tuple, uint32, uint64, ulid$1 as ulid, union, unknown, url, uuid$1 as uuid, uuidv4, uuidv6, uuidv7, xid$1 as xid, xor };
}
declare namespace core {
	export { $Decode, $DecodeAsync, $DiscriminatedOption, $DiscriminatorValue, $Encode, $EncodeAsync, $InferEnumInput, $InferEnumOutput, $InferInnerFunctionType, $InferInnerFunctionTypeAsync, $InferObjectInput, $InferObjectOutput, $InferOuterFunctionType, $InferOuterFunctionTypeAsync, $InferTupleInputType, $InferTupleOutputType, $InferUnionInput, $InferUnionOutput, $InferZodRecordInput, $InferZodRecordOutput, $Parse, $ParseAsync, $PartsToTemplateLiteral, $RefinementCtx, $SafeDecode, $SafeDecodeAsync, $SafeEncode, $SafeEncodeAsync, $SafeParse, $SafeParseAsync, $Validate, $ValidateAsync, $ZodAny, $ZodAnyDef, $ZodAnyInternals, $ZodAnyParams, $ZodArray, $ZodArrayDef, $ZodArrayInternals, $ZodArrayParams, $ZodAsyncError, $ZodBase64, $ZodBase64Def, $ZodBase64Internals, $ZodBase64Params, $ZodBase64URL, $ZodBase64URLDef, $ZodBase64URLInternals, $ZodBase64URLParams, $ZodBigInt, $ZodBigIntDef, $ZodBigIntFormat, $ZodBigIntFormatDef, $ZodBigIntFormatInternals, $ZodBigIntFormatParams, $ZodBigIntFormats, $ZodBigIntInternals, $ZodBigIntParams, $ZodBoolean, $ZodBooleanDef, $ZodBooleanInternals, $ZodBooleanParams, $ZodBranded, $ZodCIDRv4, $ZodCIDRv4Def, $ZodCIDRv4Internals, $ZodCIDRv4Params, $ZodCIDRv6, $ZodCIDRv6Def, $ZodCIDRv6Internals, $ZodCIDRv6Params, $ZodCUID, $ZodCUID2, $ZodCUID2Def, $ZodCUID2Internals, $ZodCUID2Params, $ZodCUIDDef, $ZodCUIDInternals, $ZodCUIDParams, $ZodCatch, $ZodCatchCtx, $ZodCatchDef, $ZodCatchInternals, $ZodCatchParams, $ZodCheck, $ZodCheckBase64Params, $ZodCheckBase64URLParams, $ZodCheckBigIntFormat, $ZodCheckBigIntFormatDef, $ZodCheckBigIntFormatInternals, $ZodCheckBigIntFormatParams, $ZodCheckCIDRv4Params, $ZodCheckCIDRv6Params, $ZodCheckCUID2Params, $ZodCheckCUIDParams, $ZodCheckCreditCardParams, $ZodCheckDef, $ZodCheckE164Params, $ZodCheckEmailParams, $ZodCheckEmojiParams, $ZodCheckEndsWith, $ZodCheckEndsWithDef, $ZodCheckEndsWithInternals, $ZodCheckEndsWithParams, $ZodCheckGUIDParams, $ZodCheckGreaterThan, $ZodCheckGreaterThanDef, $ZodCheckGreaterThanInternals, $ZodCheckGreaterThanParams, $ZodCheckIBANParams, $ZodCheckIPv4Params, $ZodCheckIPv6Params, $ZodCheckISODateParams, $ZodCheckISODateTimeParams, $ZodCheckISODurationParams, $ZodCheckISOTimeParams, $ZodCheckIncludes, $ZodCheckIncludesDef, $ZodCheckIncludesInternals, $ZodCheckIncludesParams, $ZodCheckInternals, $ZodCheckJWTParams, $ZodCheckKSUIDParams, $ZodCheckLengthEquals, $ZodCheckLengthEqualsDef, $ZodCheckLengthEqualsInternals, $ZodCheckLengthEqualsParams, $ZodCheckLessThan, $ZodCheckLessThanDef, $ZodCheckLessThanInternals, $ZodCheckLessThanParams, $ZodCheckLowerCase, $ZodCheckLowerCaseDef, $ZodCheckLowerCaseInternals, $ZodCheckLowerCaseParams, $ZodCheckMACParams, $ZodCheckMaxLength, $ZodCheckMaxLengthDef, $ZodCheckMaxLengthInternals, $ZodCheckMaxLengthParams, $ZodCheckMaxSize, $ZodCheckMaxSizeDef, $ZodCheckMaxSizeInternals, $ZodCheckMaxSizeParams, $ZodCheckMimeType, $ZodCheckMimeTypeDef, $ZodCheckMimeTypeInternals, $ZodCheckMimeTypeParams, $ZodCheckMinLength, $ZodCheckMinLengthDef, $ZodCheckMinLengthInternals, $ZodCheckMinLengthParams, $ZodCheckMinSize, $ZodCheckMinSizeDef, $ZodCheckMinSizeInternals, $ZodCheckMinSizeParams, $ZodCheckMultipleOf, $ZodCheckMultipleOfDef, $ZodCheckMultipleOfInternals, $ZodCheckMultipleOfParams, $ZodCheckNanoIDParams, $ZodCheckNumberFormat, $ZodCheckNumberFormatDef, $ZodCheckNumberFormatInternals, $ZodCheckNumberFormatParams, $ZodCheckOverwrite, $ZodCheckOverwriteDef, $ZodCheckOverwriteInternals, $ZodCheckProperties, $ZodCheckPropertiesDef, $ZodCheckPropertiesInput, $ZodCheckPropertiesInternals, $ZodCheckPropertiesParams, $ZodCheckProperty, $ZodCheckPropertyDef, $ZodCheckPropertyInternals, $ZodCheckPropertyParams, $ZodCheckRegex, $ZodCheckRegexDef, $ZodCheckRegexInternals, $ZodCheckRegexParams, $ZodCheckSizeEquals, $ZodCheckSizeEqualsDef, $ZodCheckSizeEqualsInternals, $ZodCheckSizeEqualsParams, $ZodCheckStartsWith, $ZodCheckStartsWithDef, $ZodCheckStartsWithInternals, $ZodCheckStartsWithParams, $ZodCheckStringFormat, $ZodCheckStringFormatDef, $ZodCheckStringFormatInternals, $ZodCheckStringFormatParams, $ZodCheckULIDParams, $ZodCheckURLParams, $ZodCheckUUIDParams, $ZodCheckUUIDv4Params, $ZodCheckUUIDv6Params, $ZodCheckUUIDv7Params, $ZodCheckUpperCase, $ZodCheckUpperCaseDef, $ZodCheckUpperCaseInternals, $ZodCheckUpperCaseParams, $ZodCheckXIDParams, $ZodChecks, $ZodCodec, $ZodCodecDef, $ZodCodecInternals, $ZodConfig, $ZodCreditCard, $ZodCreditCardDef, $ZodCreditCardInternals, $ZodCreditCardParams, $ZodCustom, $ZodCustomDef, $ZodCustomInternals, $ZodCustomParams, $ZodCustomStringFormat, $ZodCustomStringFormatDef, $ZodCustomStringFormatInternals, $ZodCyclicError, $ZodDate, $ZodDateDef, $ZodDateInternals, $ZodDateParams, $ZodDefault, $ZodDefaultDef, $ZodDefaultInternals, $ZodDefaultParams, $ZodDiscriminatedUnion, $ZodDiscriminatedUnionDef, $ZodDiscriminatedUnionInternals, $ZodDiscriminatedUnionParams, $ZodE164, $ZodE164Def, $ZodE164Internals, $ZodE164Params, $ZodEmail, $ZodEmailDef, $ZodEmailInternals, $ZodEmailParams, $ZodEmoji, $ZodEmojiDef, $ZodEmojiInternals, $ZodEmojiParams, $ZodEncodeError, $ZodEnum, $ZodEnumDef, $ZodEnumInternals, $ZodEnumParams, $ZodError, $ZodErrorClass, $ZodErrorMap, $ZodErrorTree, $ZodExactOptional, $ZodExactOptionalDef, $ZodExactOptionalInternals, $ZodFile, $ZodFileDef, $ZodFileInternals, $ZodFileParams, $ZodFlattenedError, $ZodFormattedError, $ZodFunction, $ZodFunctionArgs, $ZodFunctionDef, $ZodFunctionIn, $ZodFunctionInternals, $ZodFunctionOut, $ZodFunctionParams, $ZodGUID, $ZodGUIDDef, $ZodGUIDInternals, $ZodGUIDParams, $ZodIBAN, $ZodIBANDef, $ZodIBANInternals, $ZodIBANParams, $ZodIPv4, $ZodIPv4Def, $ZodIPv4Internals, $ZodIPv4Params, $ZodIPv6, $ZodIPv6Def, $ZodIPv6Internals, $ZodIPv6Params, $ZodISODate, $ZodISODateDef, $ZodISODateInternals, $ZodISODateParams, $ZodISODateTime, $ZodISODateTimeDef, $ZodISODateTimeInternals, $ZodISODateTimeParams, $ZodISODuration, $ZodISODurationDef, $ZodISODurationInternals, $ZodISODurationParams, $ZodISOTime, $ZodISOTimeDef, $ZodISOTimeInternals, $ZodISOTimeParams, $ZodInternalIssue, $ZodIntersection, $ZodIntersectionDef, $ZodIntersectionInternals, $ZodIntersectionParams, $ZodInvalidTypeExpected, $ZodIssue, $ZodIssueBase, $ZodIssueCode, $ZodIssueCustom, $ZodIssueInvalidElement, $ZodIssueInvalidKey, $ZodIssueInvalidStringFormat, $ZodIssueInvalidType, $ZodIssueInvalidUnion, $ZodIssueInvalidValue, $ZodIssueNotMultipleOf, $ZodIssueStringCommonFormats, $ZodIssueStringEndsWith, $ZodIssueStringIncludes, $ZodIssueStringInvalidJWT, $ZodIssueStringInvalidRegex, $ZodIssueStringStartsWith, $ZodIssueTooBig, $ZodIssueTooSmall, $ZodIssueUnrecognizedKeys, $ZodJWT, $ZodJWTDef, $ZodJWTInternals, $ZodJWTParams, $ZodKSUID, $ZodKSUIDDef, $ZodKSUIDInternals, $ZodKSUIDParams, $ZodLazy, $ZodLazyDef, $ZodLazyInternals, $ZodLazyParams, $ZodLiteral, $ZodLiteralDef, $ZodLiteralInternals, $ZodLiteralParams, $ZodLooseShape, $ZodMAC, $ZodMACDef, $ZodMACInternals, $ZodMACParams, $ZodMap, $ZodMapDef, $ZodMapInternals, $ZodMapParams, $ZodMemoizer, $ZodNaN, $ZodNaNDef, $ZodNaNInternals, $ZodNaNParams, $ZodNanoID, $ZodNanoIDDef, $ZodNanoIDInternals, $ZodNanoIDParams, $ZodNarrow, $ZodNever, $ZodNeverDef, $ZodNeverInternals, $ZodNeverParams, $ZodNonOptional, $ZodNonOptionalDef, $ZodNonOptionalInternals, $ZodNonOptionalParams, $ZodNull, $ZodNullDef, $ZodNullInternals, $ZodNullParams, $ZodNullable, $ZodNullableDef, $ZodNullableInternals, $ZodNullableParams, $ZodNumber, $ZodNumberDef, $ZodNumberFormat, $ZodNumberFormatDef, $ZodNumberFormatInternals, $ZodNumberFormatParams, $ZodNumberFormats, $ZodNumberInternals, $ZodNumberParams, $ZodObject, $ZodObjectConfig, $ZodObjectDef, $ZodObjectInternals, $ZodObjectJIT, $ZodObjectParams, $ZodOptional, $ZodOptionalDef, $ZodOptionalInternals, $ZodOptionalParams, $ZodPipe, $ZodPipeDef, $ZodPipeInternals, $ZodPipeParams, $ZodPrefault, $ZodPrefaultDef, $ZodPrefaultInternals, $ZodPreprocess, $ZodPreprocessDef, $ZodPreprocessInternals, $ZodPromise, $ZodPromiseDef, $ZodPromiseInternals, $ZodPromiseParams, $ZodRawIssue, $ZodReadonly, $ZodReadonlyDef, $ZodReadonlyInternals, $ZodReadonlyParams, $ZodRealError$1 as $ZodRealError, $ZodRecord, $ZodRecordDef, $ZodRecordInternals, $ZodRecordKey, $ZodRecordParams, $ZodRegistry, $ZodSet, $ZodSetDef, $ZodSetInternals, $ZodSetParams, $ZodShape, $ZodStandardSchema, $ZodString, $ZodStringBoolParams, $ZodStringDef, $ZodStringFormat, $ZodStringFormatChecks, $ZodStringFormatDef, $ZodStringFormatInternals, $ZodStringFormatIssues, $ZodStringFormatParams, $ZodStringFormatTypes, $ZodStringFormats, $ZodStringInternals, $ZodStringParams, $ZodSuccess, $ZodSuccessDef, $ZodSuccessInternals, $ZodSuccessParams, $ZodSuperRefineIssue, $ZodSuperRefineParams, $ZodSymbol, $ZodSymbolDef, $ZodSymbolInternals, $ZodSymbolParams, $ZodTemplateLiteral, $ZodTemplateLiteralDef, $ZodTemplateLiteralInternals, $ZodTemplateLiteralParams, $ZodTemplateLiteralPart, $ZodTransform, $ZodTransformDef, $ZodTransformInternals, $ZodTransformParams, $ZodTuple, $ZodTupleDef, $ZodTupleInternals, $ZodTupleParams, $ZodType, $ZodTypeDef, $ZodTypeDiscriminable, $ZodTypeDiscriminableInternals, $ZodTypeInternals, $ZodTypes, $ZodULID, $ZodULIDDef, $ZodULIDInternals, $ZodULIDParams, $ZodURL, $ZodURLDef, $ZodURLInternals, $ZodURLParams, $ZodUUID, $ZodUUIDDef, $ZodUUIDInternals, $ZodUUIDParams, $ZodUUIDv4Params, $ZodUUIDv6Params, $ZodUUIDv7Params, $ZodUndefined, $ZodUndefinedDef, $ZodUndefinedInternals, $ZodUndefinedParams, $ZodUnion, $ZodUnionDef, $ZodUnionInternals, $ZodUnionParams, $ZodUnknown, $ZodUnknownDef, $ZodUnknownInternals, $ZodUnknownParams, $ZodVoid, $ZodVoidDef, $ZodVoidInternals, $ZodVoidParams, $ZodXID, $ZodXIDDef, $ZodXIDInternals, $ZodXIDParams, $ZodXor, $ZodXorInternals, $ZodXorParams, $brand, $catchall, $constructor, $constructorParams, $input, $loose, $output, $partial, $replace, $strict, $strip, CheckFn, CheckParams, CheckStringFormatParams, CheckTypeParams, CompileOptions, ConcatenateTupleOfStrings, ConvertPartsToStringTuple, Doc, File$1 as File, GlobalMeta, INVALID, JSONSchema$1 as JSONSchema, JSONSchemaGenerator, JSONSchemaGeneratorParams, JSONSchemaMeta, NEVER, Params, ParseContext, ParseContextInternal, ParsePayload, ProcessParams, Processor, RegistryToJSONSchemaParams, Seen, SomeType, StringFormatParams, TimePrecision, ToJSONSchemaContext, ToJSONSchemaParams, ToTemplateLiteral, TypeParams, URL_BAD_FORMAT, URL_UNPARSEABLE, UnrepresentableHandler, ZodCompileAsyncError, ZodCompileUnsupportedError, ZodStandardJSONSchemaPayload, ZodStandardSchemaWithJSON, _$ZodType, _$ZodTypeInternals, _any, _array, _base64, _base64url, _bigint, _boolean, _catch, _check, _cidrv4, _cidrv6, _coercedBigint, _coercedBoolean, _coercedDate, _coercedNumber, _coercedString, _creditCard, _cuid, _cuid2, _custom, _date, _decode, _decodeAsync, _default$63 as _default, _discriminatedUnion, _e164, _email, _emoji, _encode, _encodeAsync, _endsWith, _enum, _file, _float32, _float64, _gt, _gte, _gte as _min, _guid, _iban, _includes, _int, _int32, _int64, _intersection, _ipv4, _ipv6, _isoDate, _isoDateTime, _isoDuration, _isoTime, _jwt, _ksuid, _lazy, _length, _literal, _lowercase, _lt, _lte, _lte as _max, _mac, _map, _maxLength, _maxSize, _mime, _minLength, _minSize, _multipleOf, _nan, _nanoid, _nativeEnum, _negative, _never, _nonnegative, _nonoptional, _nonpositive, _normalize, _null$1 as _null, _nullable, _number, _optional, _overwrite, _parse, _parseAsync, _pipe, _positive, _promise, _properties, _property, _readonly, _record, _refine, _regex, _safeDecode, _safeDecodeAsync, _safeEncode, _safeEncodeAsync, _safeParse, _safeParseAsync, _set, _size, _slugify, _startsWith, _string, _stringFormat, _stringbool, _success, _superRefine, _symbol, _templateLiteral, _toLowerCase, _toUpperCase, _transform, _trim, _tuple, _uint32, _uint64, _ulid, _undefined$1 as _undefined, _union, _unknown, _uppercase, _url, _uuid, _uuidv4, _uuidv6, _uuidv7, _void, _xid, _xor, base64Charset, base64urlCharset, canParseURL, clone, compile, compileFn, config, createStandardJSONSchemaMethod, createToJSONSchemaMethod, decode, decodeAsync, describe, encode, encodeAsync, extractDefs, finalize, flattenError, formatError, getDiscriminatedOption, globalConfig, globalRegistry, handleUnrepresentable, initializeContext, input, isBackEdge, isRecursiveSchema, isValidBase64, isValidBase64URL, isValidCIDRv6, isValidCreditCard, isValidIBAN, isValidIPv6, isValidJWT, locales, memoizer, mergeValues, meta, output, output as infer, parse, parseAsync, parseURLObject, prettifyError, processSchema, processSchema as process, regexes, registry, safeDecode, safeDecodeAsync, safeEncode, safeEncodeAsync, safeParse, safeParseAsync, standardProps, stripTabAndNewline, toDotPath, toJSONSchema, toZod, treeifyError, urlHostnameOk, urlProtocolOk, util, validate, validateAsync, validateURL, version, withParser };
}
declare namespace iso {
	export { ZodISODate, ZodISODateTime, ZodISODuration, ZodISOTime, date$2 as date, datetime$1 as datetime, duration$1 as duration, time$1 as time };
}
declare namespace z {
	export { $RefinementCtx as RefinementCtx, $brand, $input, $output, BRAND, CompileOptions, GlobalMeta, INVALID, Infer, IssueData, JSONType, NEVER, SafeExtendShape, Schema$1 as Schema, TimePrecision, TypeOf, ZodAny, ZodArray, ZodBase64, ZodBase64URL, ZodBigInt, ZodBigIntFormat, ZodBoolean, ZodCIDRv4, ZodCIDRv6, ZodCUID, ZodCUID2, ZodCatch, ZodCodec, ZodCoercedBigInt, ZodCoercedBoolean, ZodCoercedDate, ZodCoercedNumber, ZodCoercedString, ZodCompileAsyncError, ZodCompileUnsupportedError, ZodCreditCard, ZodCustom, ZodCustomStringFormat, ZodDate, ZodDefault, ZodDiscriminatedUnion, ZodE164, ZodEmail, ZodEmoji, ZodEnum, ZodError, ZodErrorMap, ZodExactOptional, ZodFile, ZodFirstPartySchemaTypes, ZodFirstPartyTypeKind, ZodFlattenedError, ZodFloat32, ZodFloat64, ZodFormattedError, ZodFunction, ZodGUID, ZodIBAN, ZodIPv4, ZodIPv6, ZodISODate, ZodISODateTime, ZodISODuration, ZodISOTime, ZodInstanceOf, ZodInt, ZodInt32, ZodInt64, ZodIntersection, ZodIssue, ZodIssueCode, ZodJSONSchema, ZodJSONSchemaInternals, ZodJWT, ZodKSUID, ZodLazy, ZodLiteral, ZodMAC, ZodMap, ZodNaN, ZodNanoID, ZodNever, ZodNonOptional, ZodNull, ZodNullable, ZodNumber, ZodNumberFormat, ZodObject, ZodOptional, ZodPipe, ZodPrefault, ZodPreprocess, ZodPromise, ZodRawShape, ZodReadonly, ZodRealError, ZodRecord, ZodSafeParseError, ZodSafeParseResult, ZodSafeParseSuccess, ZodSchema, ZodSet, ZodStandardSchemaWithJSON$1 as ZodStandardSchemaWithJSON, ZodString, ZodStringFormat, ZodSuccess, ZodSymbol, ZodTemplateLiteral, ZodTransform, ZodTuple, ZodType, ZodTypeAny, ZodUInt32, ZodUInt64, ZodULID, ZodURL, ZodUUID, ZodUndefined, ZodUnion, ZodUnknown, ZodVoid, ZodXID, ZodXor, _ZodBigInt, _ZodBoolean, _ZodDate, _ZodNumber, _ZodString, _ZodType, _catch$1 as catch, _default$64 as _default, _endsWith as endsWith, _enum$1 as enum, _function, _function as function, _gt as gt, _gte as gte, _includes as includes, _instanceof as instanceof, _length as length, _lowercase as lowercase, _lt as lt, _lte as lte, _maxLength as maxLength, _maxSize as maxSize, _mime as mime, _minLength as minLength, _minSize as minSize, _multipleOf as multipleOf, _negative as negative, _nonnegative as nonnegative, _nonpositive as nonpositive, _normalize as normalize, _null$2 as null, _overwrite as overwrite, _positive as positive, _properties as properties, _property as property, _regex as regex, _size as size, _slugify as slugify, _startsWith as startsWith, _toLowerCase as toLowerCase, _toUpperCase as toUpperCase, _trim as trim, _undefined$2 as undefined, _uppercase as uppercase, _void$1 as void, any, array, base64$1 as base64, base64url$1 as base64url, bigint$1 as bigint, boolean$1 as boolean, check, cidrv4$1 as cidrv4, cidrv6$1 as cidrv6, clone, codec, coerce, compile, config, core, creditCard$1 as creditCard, cuid$1 as cuid, cuid2$1 as cuid2, currencyCode$1 as currencyCode, custom, date$1 as date, decode$1 as decode, decodeAsync$1 as decodeAsync, deepPartial, describe$1 as describe, discriminatedUnion, e164$1 as e164, email$1 as email, emoji$1 as emoji, encode$1 as encode, encodeAsync$1 as encodeAsync, exactOptional, file, flattenError, float32, float64, formatError, fromJSONSchema, getDiscriminatedOption, getErrorMap, globalRegistry, guid$1 as guid, hash, hex$1 as hex, hostname$1 as hostname, httpUrl, iban$1 as iban, inferFlattenedErrors, inferFormattedError, input$1 as input, int, int32, int64, intersection, invertCodec, ipv4$1 as ipv4, ipv6$1 as ipv6, iso, json, jwt, keyof, ksuid$1 as ksuid, lazy, literal, locales, looseObject, looseRecord, mac$1 as mac, map, memoizer, meta$1 as meta, nan, nanoid$1 as nanoid, nativeEnum, never, nonoptional, nullable, nullish$1 as nullish, number$1 as number, object, optional, output as infer, output$1 as output, parse$1 as parse, parseAsync$1 as parseAsync, partialRecord, pipe, prefault, preprocess, prettifyError, promise, readonly, record, refine, regexes, registry, safeDecode$1 as safeDecode, safeDecodeAsync$1 as safeDecodeAsync, safeEncode$1 as safeEncode, safeEncodeAsync$1 as safeEncodeAsync, safeParse$1 as safeParse, safeParseAsync$1 as safeParseAsync, set, setErrorMap, strictObject, string$1 as string, stringFormat, stringbool, success, superRefine, symbol, templateLiteral, toJSONSchema, toZod, transform, treeifyError, tuple, uint32, uint64, ulid$1 as ulid, union, unknown, url, util, uuid$1 as uuid, uuidv4, uuidv6, uuidv7, validate, validateAsync, withParser, xid$1 as xid, xor };
}

export {
	AgendaScope$1 as AgendaScope,
};

export {};

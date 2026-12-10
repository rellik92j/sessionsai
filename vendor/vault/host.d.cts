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
	/** Too large to diff; counts are line totals, `lines` is empty. */
	truncated?: boolean;
}
interface FieldChange {
	/** Dotted path into the frontmatter: "dueDate", "sync.state", "labels". */
	field: string;
	/** Rendered value. Absent means the field was not present on that side. */
	before?: string;
	after?: string;
	/** Which entries came and went. Present for array fields with a change. */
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
}
type Primitive = string | number | symbol | bigint | boolean | null | undefined;
type Scalars = Primitive | Primitive[];
declare namespace util {
	type AssertEqual<T, U> = (<V>() => V extends T ? 1 : 2) extends <V>() => V extends U ? 1 : 2 ? true : false;
	export type isAny<T> = 0 extends 1 & T ? true : false;
	export const assertEqual: <A, B>(_: AssertEqual<A, B>) => void;
	export function assertIs<T>(_arg: T): void;
	export function assertNever(_x: never): never;
	export type Omit<T, K extends keyof T> = Pick<T, Exclude<keyof T, K>>;
	export type OmitKeys<T, K extends string> = Pick<T, Exclude<keyof T, K>>;
	export type MakePartial<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
	export type Exactly<T, X> = T & Record<Exclude<keyof X, keyof T>, never>;
	export type InexactPartial<T> = {
		[k in keyof T]?: T[k] | undefined;
	};
	export const arrayToEnum: <T extends string, U extends [
		T,
		...T[]
	]>(items: U) => {
		[k in U[number]]: k;
	};
	export const getValidEnumValues: (obj: any) => any[];
	export const objectValues: (obj: any) => any[];
	export const objectKeys: ObjectConstructor["keys"];
	export const find: <T>(arr: T[], checker: (arg: T) => any) => T | undefined;
	export type identity<T> = objectUtil.identity<T>;
	export type flatten<T> = objectUtil.flatten<T>;
	export type noUndefined<T> = T extends undefined ? never : T;
	export const isInteger: NumberConstructor["isInteger"];
	export function joinValues<T extends any[]>(array: T, separator?: string): string;
	export const jsonStringifyReplacer: (_: string, value: any) => any;
	export {};
}
declare namespace objectUtil {
	export type MergeShapes<U, V> = keyof U & keyof V extends never ? U & V : {
		[k in Exclude<keyof U, keyof V>]: U[k];
	} & V;
	type optionalKeys<T extends object> = {
		[k in keyof T]: undefined extends T[k] ? k : never;
	}[keyof T];
	type requiredKeys<T extends object> = {
		[k in keyof T]: undefined extends T[k] ? never : k;
	}[keyof T];
	export type addQuestionMarks<T extends object, _O = any> = {
		[K in requiredKeys<T>]: T[K];
	} & {
		[K in optionalKeys<T>]?: T[K];
	} & {
		[k in keyof T]?: unknown;
	};
	export type identity<T> = T;
	export type flatten<T> = identity<{
		[k in keyof T]: T[k];
	}>;
	export type noNeverKeys<T> = {
		[k in keyof T]: [
			T[k]
		] extends [
			never
		] ? never : k;
	}[keyof T];
	export type noNever<T> = identity<{
		[k in noNeverKeys<T>]: k extends keyof T ? T[k] : never;
	}>;
	export const mergeShapes: <U, T>(first: U, second: T) => T & U;
	export type extendShape<A extends object, B extends object> = keyof A & keyof B extends never ? A & B : {
		[K in keyof A as K extends keyof B ? never : K]: A[K];
	} & {
		[K in keyof B]: B[K];
	};
	export {};
}
declare const ZodParsedType: {
	string: "string";
	nan: "nan";
	number: "number";
	integer: "integer";
	float: "float";
	boolean: "boolean";
	date: "date";
	bigint: "bigint";
	symbol: "symbol";
	function: "function";
	undefined: "undefined";
	null: "null";
	array: "array";
	object: "object";
	unknown: "unknown";
	promise: "promise";
	void: "void";
	never: "never";
	map: "map";
	set: "set";
};
type ZodParsedType = keyof typeof ZodParsedType;
declare const getParsedType: (data: any) => ZodParsedType;
type allKeys<T> = T extends any ? keyof T : never;
type inferFlattenedErrors<T extends ZodType<any, any, any>, U = string> = typeToFlattenedError<TypeOf<T>, U>;
type typeToFlattenedError<T, U = string> = {
	formErrors: U[];
	fieldErrors: {
		[P in allKeys<T>]?: U[];
	};
};
declare const ZodIssueCode: {
	invalid_type: "invalid_type";
	invalid_literal: "invalid_literal";
	custom: "custom";
	invalid_union: "invalid_union";
	invalid_union_discriminator: "invalid_union_discriminator";
	invalid_enum_value: "invalid_enum_value";
	unrecognized_keys: "unrecognized_keys";
	invalid_arguments: "invalid_arguments";
	invalid_return_type: "invalid_return_type";
	invalid_date: "invalid_date";
	invalid_string: "invalid_string";
	too_small: "too_small";
	too_big: "too_big";
	invalid_intersection_types: "invalid_intersection_types";
	not_multiple_of: "not_multiple_of";
	not_finite: "not_finite";
};
type ZodIssueCode = keyof typeof ZodIssueCode;
type ZodIssueBase = {
	path: (string | number)[];
	message?: string | undefined;
};
interface ZodInvalidTypeIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.invalid_type;
	expected: ZodParsedType;
	received: ZodParsedType;
}
interface ZodInvalidLiteralIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.invalid_literal;
	expected: unknown;
	received: unknown;
}
interface ZodUnrecognizedKeysIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.unrecognized_keys;
	keys: string[];
}
interface ZodInvalidUnionIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.invalid_union;
	unionErrors: ZodError[];
}
interface ZodInvalidUnionDiscriminatorIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.invalid_union_discriminator;
	options: Primitive[];
}
interface ZodInvalidEnumValueIssue extends ZodIssueBase {
	received: string | number;
	code: typeof ZodIssueCode.invalid_enum_value;
	options: (string | number)[];
}
interface ZodInvalidArgumentsIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.invalid_arguments;
	argumentsError: ZodError;
}
interface ZodInvalidReturnTypeIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.invalid_return_type;
	returnTypeError: ZodError;
}
interface ZodInvalidDateIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.invalid_date;
}
type StringValidation = "email" | "url" | "emoji" | "uuid" | "nanoid" | "regex" | "cuid" | "cuid2" | "ulid" | "datetime" | "date" | "time" | "duration" | "ip" | "cidr" | "base64" | "jwt" | "base64url" | {
	includes: string;
	position?: number | undefined;
} | {
	startsWith: string;
} | {
	endsWith: string;
};
interface ZodInvalidStringIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.invalid_string;
	validation: StringValidation;
}
interface ZodTooSmallIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.too_small;
	minimum: number | bigint;
	inclusive: boolean;
	exact?: boolean;
	type: "array" | "string" | "number" | "set" | "date" | "bigint";
}
interface ZodTooBigIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.too_big;
	maximum: number | bigint;
	inclusive: boolean;
	exact?: boolean;
	type: "array" | "string" | "number" | "set" | "date" | "bigint";
}
interface ZodInvalidIntersectionTypesIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.invalid_intersection_types;
}
interface ZodNotMultipleOfIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.not_multiple_of;
	multipleOf: number | bigint;
}
interface ZodNotFiniteIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.not_finite;
}
interface ZodCustomIssue extends ZodIssueBase {
	code: typeof ZodIssueCode.custom;
	params?: {
		[k: string]: any;
	};
}
type DenormalizedError = {
	[k: string]: DenormalizedError | string[];
};
type ZodIssueOptionalMessage = ZodInvalidTypeIssue | ZodInvalidLiteralIssue | ZodUnrecognizedKeysIssue | ZodInvalidUnionIssue | ZodInvalidUnionDiscriminatorIssue | ZodInvalidEnumValueIssue | ZodInvalidArgumentsIssue | ZodInvalidReturnTypeIssue | ZodInvalidDateIssue | ZodInvalidStringIssue | ZodTooSmallIssue | ZodTooBigIssue | ZodInvalidIntersectionTypesIssue | ZodNotMultipleOfIssue | ZodNotFiniteIssue | ZodCustomIssue;
type ZodIssue = ZodIssueOptionalMessage & {
	fatal?: boolean | undefined;
	message: string;
};
declare const quotelessJson: (obj: any) => string;
type recursiveZodFormattedError<T> = T extends [
	any,
	...any[]
] ? {
	[K in keyof T]?: ZodFormattedError<T[K]>;
} : T extends any[] ? {
	[k: number]: ZodFormattedError<T[number]>;
} : T extends object ? {
	[K in keyof T]?: ZodFormattedError<T[K]>;
} : unknown;
type ZodFormattedError<T, U = string> = {
	_errors: U[];
} & recursiveZodFormattedError<NonNullable<T>>;
type inferFormattedError<T extends ZodType<any, any, any>, U = string> = ZodFormattedError<TypeOf<T>, U>;
declare class ZodError<T = any> extends Error {
	issues: ZodIssue[];
	get errors(): ZodIssue[];
	constructor(issues: ZodIssue[]);
	format(): ZodFormattedError<T>;
	format<U>(mapper: (issue: ZodIssue) => U): ZodFormattedError<T, U>;
	static create: (issues: ZodIssue[]) => ZodError<any>;
	static assert(value: unknown): asserts value is ZodError;
	toString(): string;
	get message(): string;
	get isEmpty(): boolean;
	addIssue: (sub: ZodIssue) => void;
	addIssues: (subs?: ZodIssue[]) => void;
	flatten(): typeToFlattenedError<T>;
	flatten<U>(mapper?: (issue: ZodIssue) => U): typeToFlattenedError<T, U>;
	get formErrors(): typeToFlattenedError<T, string>;
}
type stripPath<T extends object> = T extends any ? util.OmitKeys<T, "path"> : never;
type IssueData = stripPath<ZodIssueOptionalMessage> & {
	path?: (string | number)[];
	fatal?: boolean | undefined;
};
type ErrorMapCtx = {
	defaultError: string;
	data: any;
};
type ZodErrorMap = (issue: ZodIssueOptionalMessage, _ctx: ErrorMapCtx) => {
	message: string;
};
declare const errorMap: ZodErrorMap;
declare function setErrorMap(map: ZodErrorMap): void;
declare function getErrorMap(): ZodErrorMap;
declare const makeIssue: (params: {
	data: any;
	path: (string | number)[];
	errorMaps: ZodErrorMap[];
	issueData: IssueData;
}) => ZodIssue;
type ParseParams = {
	path: (string | number)[];
	errorMap: ZodErrorMap;
	async: boolean;
};
type ParsePathComponent = string | number;
type ParsePath = ParsePathComponent[];
declare const EMPTY_PATH: ParsePath;
interface ParseContext {
	readonly common: {
		readonly issues: ZodIssue[];
		readonly contextualErrorMap?: ZodErrorMap | undefined;
		readonly async: boolean;
	};
	readonly path: ParsePath;
	readonly schemaErrorMap?: ZodErrorMap | undefined;
	readonly parent: ParseContext | null;
	readonly data: any;
	readonly parsedType: ZodParsedType;
}
type ParseInput = {
	data: any;
	path: (string | number)[];
	parent: ParseContext;
};
declare function addIssueToContext(ctx: ParseContext, issueData: IssueData): void;
type ObjectPair = {
	key: SyncParseReturnType<any>;
	value: SyncParseReturnType<any>;
};
declare class ParseStatus {
	value: "aborted" | "dirty" | "valid";
	dirty(): void;
	abort(): void;
	static mergeArray(status: ParseStatus, results: SyncParseReturnType<any>[]): SyncParseReturnType;
	static mergeObjectAsync(status: ParseStatus, pairs: {
		key: ParseReturnType<any>;
		value: ParseReturnType<any>;
	}[]): Promise<SyncParseReturnType<any>>;
	static mergeObjectSync(status: ParseStatus, pairs: {
		key: SyncParseReturnType<any>;
		value: SyncParseReturnType<any>;
		alwaysSet?: boolean;
	}[]): SyncParseReturnType;
}
interface ParseResult {
	status: "aborted" | "dirty" | "valid";
	data: any;
}
type INVALID = {
	status: "aborted";
};
declare const INVALID: INVALID;
type DIRTY<T> = {
	status: "dirty";
	value: T;
};
declare const DIRTY: <T>(value: T) => DIRTY<T>;
type OK<T> = {
	status: "valid";
	value: T;
};
declare const OK: <T>(value: T) => OK<T>;
type SyncParseReturnType<T = any> = OK<T> | DIRTY<T> | INVALID;
type AsyncParseReturnType<T> = Promise<SyncParseReturnType<T>>;
type ParseReturnType<T> = SyncParseReturnType<T> | AsyncParseReturnType<T>;
declare const isAborted: (x: ParseReturnType<any>) => x is INVALID;
declare const isDirty: <T>(x: ParseReturnType<T>) => x is OK<T> | DIRTY<T>;
declare const isValid: <T>(x: ParseReturnType<T>) => x is OK<T>;
declare const isAsync: <T>(x: ParseReturnType<T>) => x is AsyncParseReturnType<T>;
declare namespace enumUtil {
	type UnionToIntersectionFn<T> = (T extends unknown ? (k: () => T) => void : never) extends (k: infer Intersection) => void ? Intersection : never;
	type GetUnionLast<T> = UnionToIntersectionFn<T> extends () => infer Last ? Last : never;
	type UnionToTuple<T, Tuple extends unknown[] = [
	]> = [
		T
	] extends [
		never
	] ? Tuple : UnionToTuple<Exclude<T, GetUnionLast<T>>, [
		GetUnionLast<T>,
		...Tuple
	]>;
	type CastToStringTuple<T> = T extends [
		string,
		...string[]
	] ? T : never;
	export type UnionToTupleString<T> = CastToStringTuple<UnionToTuple<T>>;
	export {};
}
declare namespace errorUtil {
	type ErrMessage = string | {
		message?: string | undefined;
	};
	const errToObj: (message?: ErrMessage) => {
		message?: string | undefined;
	};
	const toString: (message?: ErrMessage) => string | undefined;
}
declare namespace partialUtil {
	type DeepPartial<T extends ZodTypeAny> = T extends ZodObject<ZodRawShape> ? ZodObject<{
		[k in keyof T["shape"]]: ZodOptional<DeepPartial<T["shape"][k]>>;
	}, T["_def"]["unknownKeys"], T["_def"]["catchall"]> : T extends ZodArray<infer Type, infer Card> ? ZodArray<DeepPartial<Type>, Card> : T extends ZodOptional<infer Type> ? ZodOptional<DeepPartial<Type>> : T extends ZodNullable<infer Type> ? ZodNullable<DeepPartial<Type>> : T extends ZodTuple<infer Items> ? {
		[k in keyof Items]: Items[k] extends ZodTypeAny ? DeepPartial<Items[k]> : never;
	} extends infer PI ? PI extends ZodTupleItems ? ZodTuple<PI> : never : never : T;
}
type StandardSchemaV1<Input = unknown, Output = Input> = {
	/**
	 * The Standard Schema properties.
	 */
	readonly "~standard": StandardSchemaV1.Props<Input, Output>;
};
declare namespace StandardSchemaV1 {
	/**
	 * The Standard Schema properties interface.
	 */
	export interface Props<Input = unknown, Output = Input> {
		/**
		 * The version number of the standard.
		 */
		readonly version: 1;
		/**
		 * The vendor name of the schema library.
		 */
		readonly vendor: string;
		/**
		 * Validates unknown input values.
		 */
		readonly validate: (value: unknown) => Result<Output> | Promise<Result<Output>>;
		/**
		 * Inferred types associated with the schema.
		 */
		readonly types?: Types<Input, Output> | undefined;
	}
	/**
	 * The result interface of the validate function.
	 */
	export type Result<Output> = SuccessResult<Output> | FailureResult;
	/**
	 * The result interface if validation succeeds.
	 */
	export interface SuccessResult<Output> {
		/**
		 * The typed output value.
		 */
		readonly value: Output;
		/**
		 * The non-existent issues.
		 */
		readonly issues?: undefined;
	}
	/**
	 * The result interface if validation fails.
	 */
	export interface FailureResult {
		/**
		 * The issues of failed validation.
		 */
		readonly issues: ReadonlyArray<Issue>;
	}
	/**
	 * The issue interface of the failure output.
	 */
	export interface Issue {
		/**
		 * The error message of the issue.
		 */
		readonly message: string;
		/**
		 * The path of the issue, if any.
		 */
		readonly path?: ReadonlyArray<PropertyKey | PathSegment> | undefined;
	}
	/**
	 * The path segment interface of the issue.
	 */
	export interface PathSegment {
		/**
		 * The key representing a path segment.
		 */
		readonly key: PropertyKey;
	}
	/**
	 * The Standard Schema types interface.
	 */
	export interface Types<Input = unknown, Output = Input> {
		/**
		 * The input type of the schema.
		 */
		readonly input: Input;
		/**
		 * The output type of the schema.
		 */
		readonly output: Output;
	}
	/**
	 * Infers the input type of a Standard Schema.
	 */
	export type InferInput<Schema extends StandardSchemaV1> = NonNullable<Schema["~standard"]["types"]>["input"];
	/**
	 * Infers the output type of a Standard Schema.
	 */
	export type InferOutput<Schema extends StandardSchemaV1> = NonNullable<Schema["~standard"]["types"]>["output"];
	export {};
}
interface RefinementCtx {
	addIssue: (arg: IssueData) => void;
	path: (string | number)[];
}
type ZodRawShape = {
	[k: string]: ZodTypeAny;
};
type ZodTypeAny = ZodType<any, any, any>;
type TypeOf<T extends ZodType<any, any, any>> = T["_output"];
type input<T extends ZodType<any, any, any>> = T["_input"];
type output<T extends ZodType<any, any, any>> = T["_output"];
type CustomErrorParams = Partial<util.Omit<ZodCustomIssue, "code">>;
interface ZodTypeDef {
	errorMap?: ZodErrorMap | undefined;
	description?: string | undefined;
}
type RawCreateParams = {
	errorMap?: ZodErrorMap | undefined;
	invalid_type_error?: string | undefined;
	required_error?: string | undefined;
	message?: string | undefined;
	description?: string | undefined;
} | undefined;
type ProcessedCreateParams = {
	errorMap?: ZodErrorMap | undefined;
	description?: string | undefined;
};
type SafeParseSuccess<Output> = {
	success: true;
	data: Output;
	error?: never;
};
type SafeParseError<Input> = {
	success: false;
	error: ZodError<Input>;
	data?: never;
};
type SafeParseReturnType<Input, Output> = SafeParseSuccess<Output> | SafeParseError<Input>;
declare abstract class ZodType<Output = any, Def extends ZodTypeDef = ZodTypeDef, Input = Output> {
	readonly _type: Output;
	readonly _output: Output;
	readonly _input: Input;
	readonly _def: Def;
	get description(): string | undefined;
	"~standard": StandardSchemaV1.Props<Input, Output>;
	abstract _parse(input: ParseInput): ParseReturnType<Output>;
	_getType(input: ParseInput): string;
	_getOrReturnCtx(input: ParseInput, ctx?: ParseContext | undefined): ParseContext;
	_processInputParams(input: ParseInput): {
		status: ParseStatus;
		ctx: ParseContext;
	};
	_parseSync(input: ParseInput): SyncParseReturnType<Output>;
	_parseAsync(input: ParseInput): AsyncParseReturnType<Output>;
	parse(data: unknown, params?: util.InexactPartial<ParseParams>): Output;
	safeParse(data: unknown, params?: util.InexactPartial<ParseParams>): SafeParseReturnType<Input, Output>;
	"~validate"(data: unknown): StandardSchemaV1.Result<Output> | Promise<StandardSchemaV1.Result<Output>>;
	parseAsync(data: unknown, params?: util.InexactPartial<ParseParams>): Promise<Output>;
	safeParseAsync(data: unknown, params?: util.InexactPartial<ParseParams>): Promise<SafeParseReturnType<Input, Output>>;
	/** Alias of safeParseAsync */
	spa: (data: unknown, params?: util.InexactPartial<ParseParams>) => Promise<SafeParseReturnType<Input, Output>>;
	refine<RefinedOutput extends Output>(check: (arg: Output) => arg is RefinedOutput, message?: string | CustomErrorParams | ((arg: Output) => CustomErrorParams)): ZodEffects<this, RefinedOutput, Input>;
	refine(check: (arg: Output) => unknown | Promise<unknown>, message?: string | CustomErrorParams | ((arg: Output) => CustomErrorParams)): ZodEffects<this, Output, Input>;
	refinement<RefinedOutput extends Output>(check: (arg: Output) => arg is RefinedOutput, refinementData: IssueData | ((arg: Output, ctx: RefinementCtx) => IssueData)): ZodEffects<this, RefinedOutput, Input>;
	refinement(check: (arg: Output) => boolean, refinementData: IssueData | ((arg: Output, ctx: RefinementCtx) => IssueData)): ZodEffects<this, Output, Input>;
	_refinement(refinement: RefinementEffect<Output>["refinement"]): ZodEffects<this, Output, Input>;
	superRefine<RefinedOutput extends Output>(refinement: (arg: Output, ctx: RefinementCtx) => arg is RefinedOutput): ZodEffects<this, RefinedOutput, Input>;
	superRefine(refinement: (arg: Output, ctx: RefinementCtx) => void): ZodEffects<this, Output, Input>;
	superRefine(refinement: (arg: Output, ctx: RefinementCtx) => Promise<void>): ZodEffects<this, Output, Input>;
	constructor(def: Def);
	optional(): ZodOptional<this>;
	nullable(): ZodNullable<this>;
	nullish(): ZodOptional<ZodNullable<this>>;
	array(): ZodArray<this>;
	promise(): ZodPromise<this>;
	or<T extends ZodTypeAny>(option: T): ZodUnion<[
		this,
		T
	]>;
	and<T extends ZodTypeAny>(incoming: T): ZodIntersection<this, T>;
	transform<NewOut>(transform: (arg: Output, ctx: RefinementCtx) => NewOut | Promise<NewOut>): ZodEffects<this, NewOut>;
	default(def: util.noUndefined<Input>): ZodDefault<this>;
	default(def: () => util.noUndefined<Input>): ZodDefault<this>;
	brand<B extends string | number | symbol>(brand?: B): ZodBranded<this, B>;
	catch(def: Output): ZodCatch<this>;
	catch(def: (ctx: {
		error: ZodError;
		input: Input;
	}) => Output): ZodCatch<this>;
	describe(description: string): this;
	pipe<T extends ZodTypeAny>(target: T): ZodPipeline<this, T>;
	readonly(): ZodReadonly<this>;
	isOptional(): boolean;
	isNullable(): boolean;
}
type IpVersion = "v4" | "v6";
type ZodStringCheck = {
	kind: "min";
	value: number;
	message?: string | undefined;
} | {
	kind: "max";
	value: number;
	message?: string | undefined;
} | {
	kind: "length";
	value: number;
	message?: string | undefined;
} | {
	kind: "email";
	message?: string | undefined;
} | {
	kind: "url";
	message?: string | undefined;
} | {
	kind: "emoji";
	message?: string | undefined;
} | {
	kind: "uuid";
	message?: string | undefined;
} | {
	kind: "nanoid";
	message?: string | undefined;
} | {
	kind: "cuid";
	message?: string | undefined;
} | {
	kind: "includes";
	value: string;
	position?: number | undefined;
	message?: string | undefined;
} | {
	kind: "cuid2";
	message?: string | undefined;
} | {
	kind: "ulid";
	message?: string | undefined;
} | {
	kind: "startsWith";
	value: string;
	message?: string | undefined;
} | {
	kind: "endsWith";
	value: string;
	message?: string | undefined;
} | {
	kind: "regex";
	regex: RegExp;
	message?: string | undefined;
} | {
	kind: "trim";
	message?: string | undefined;
} | {
	kind: "toLowerCase";
	message?: string | undefined;
} | {
	kind: "toUpperCase";
	message?: string | undefined;
} | {
	kind: "jwt";
	alg?: string;
	message?: string | undefined;
} | {
	kind: "datetime";
	offset: boolean;
	local: boolean;
	precision: number | null;
	message?: string | undefined;
} | {
	kind: "date";
	message?: string | undefined;
} | {
	kind: "time";
	precision: number | null;
	message?: string | undefined;
} | {
	kind: "duration";
	message?: string | undefined;
} | {
	kind: "ip";
	version?: IpVersion | undefined;
	message?: string | undefined;
} | {
	kind: "cidr";
	version?: IpVersion | undefined;
	message?: string | undefined;
} | {
	kind: "base64";
	message?: string | undefined;
} | {
	kind: "base64url";
	message?: string | undefined;
};
interface ZodStringDef extends ZodTypeDef {
	checks: ZodStringCheck[];
	typeName: ZodFirstPartyTypeKind.ZodString;
	coerce: boolean;
}
declare function datetimeRegex(args: {
	precision?: number | null;
	offset?: boolean;
	local?: boolean;
}): RegExp;
declare class ZodString extends ZodType<string, ZodStringDef, string> {
	_parse(input: ParseInput): ParseReturnType<string>;
	protected _regex(regex: RegExp, validation: StringValidation, message?: errorUtil.ErrMessage): ZodEffects<this, string, string>;
	_addCheck(check: ZodStringCheck): ZodString;
	email(message?: errorUtil.ErrMessage): ZodString;
	url(message?: errorUtil.ErrMessage): ZodString;
	emoji(message?: errorUtil.ErrMessage): ZodString;
	uuid(message?: errorUtil.ErrMessage): ZodString;
	nanoid(message?: errorUtil.ErrMessage): ZodString;
	cuid(message?: errorUtil.ErrMessage): ZodString;
	cuid2(message?: errorUtil.ErrMessage): ZodString;
	ulid(message?: errorUtil.ErrMessage): ZodString;
	base64(message?: errorUtil.ErrMessage): ZodString;
	base64url(message?: errorUtil.ErrMessage): ZodString;
	jwt(options?: {
		alg?: string;
		message?: string | undefined;
	}): ZodString;
	ip(options?: string | {
		version?: IpVersion;
		message?: string | undefined;
	}): ZodString;
	cidr(options?: string | {
		version?: IpVersion;
		message?: string | undefined;
	}): ZodString;
	datetime(options?: string | {
		message?: string | undefined;
		precision?: number | null;
		offset?: boolean;
		local?: boolean;
	}): ZodString;
	date(message?: string): ZodString;
	time(options?: string | {
		message?: string | undefined;
		precision?: number | null;
	}): ZodString;
	duration(message?: errorUtil.ErrMessage): ZodString;
	regex(regex: RegExp, message?: errorUtil.ErrMessage): ZodString;
	includes(value: string, options?: {
		message?: string;
		position?: number;
	}): ZodString;
	startsWith(value: string, message?: errorUtil.ErrMessage): ZodString;
	endsWith(value: string, message?: errorUtil.ErrMessage): ZodString;
	min(minLength: number, message?: errorUtil.ErrMessage): ZodString;
	max(maxLength: number, message?: errorUtil.ErrMessage): ZodString;
	length(len: number, message?: errorUtil.ErrMessage): ZodString;
	/**
	 * Equivalent to `.min(1)`
	 */
	nonempty(message?: errorUtil.ErrMessage): ZodString;
	trim(): ZodString;
	toLowerCase(): ZodString;
	toUpperCase(): ZodString;
	get isDatetime(): boolean;
	get isDate(): boolean;
	get isTime(): boolean;
	get isDuration(): boolean;
	get isEmail(): boolean;
	get isURL(): boolean;
	get isEmoji(): boolean;
	get isUUID(): boolean;
	get isNANOID(): boolean;
	get isCUID(): boolean;
	get isCUID2(): boolean;
	get isULID(): boolean;
	get isIP(): boolean;
	get isCIDR(): boolean;
	get isBase64(): boolean;
	get isBase64url(): boolean;
	get minLength(): number | null;
	get maxLength(): number | null;
	static create: (params?: RawCreateParams & {
		coerce?: true;
	}) => ZodString;
}
type ZodNumberCheck = {
	kind: "min";
	value: number;
	inclusive: boolean;
	message?: string | undefined;
} | {
	kind: "max";
	value: number;
	inclusive: boolean;
	message?: string | undefined;
} | {
	kind: "int";
	message?: string | undefined;
} | {
	kind: "multipleOf";
	value: number;
	message?: string | undefined;
} | {
	kind: "finite";
	message?: string | undefined;
};
interface ZodNumberDef extends ZodTypeDef {
	checks: ZodNumberCheck[];
	typeName: ZodFirstPartyTypeKind.ZodNumber;
	coerce: boolean;
}
declare class ZodNumber extends ZodType<number, ZodNumberDef, number> {
	_parse(input: ParseInput): ParseReturnType<number>;
	static create: (params?: RawCreateParams & {
		coerce?: boolean;
	}) => ZodNumber;
	gte(value: number, message?: errorUtil.ErrMessage): ZodNumber;
	min: (value: number, message?: errorUtil.ErrMessage) => ZodNumber;
	gt(value: number, message?: errorUtil.ErrMessage): ZodNumber;
	lte(value: number, message?: errorUtil.ErrMessage): ZodNumber;
	max: (value: number, message?: errorUtil.ErrMessage) => ZodNumber;
	lt(value: number, message?: errorUtil.ErrMessage): ZodNumber;
	protected setLimit(kind: "min" | "max", value: number, inclusive: boolean, message?: string): ZodNumber;
	_addCheck(check: ZodNumberCheck): ZodNumber;
	int(message?: errorUtil.ErrMessage): ZodNumber;
	positive(message?: errorUtil.ErrMessage): ZodNumber;
	negative(message?: errorUtil.ErrMessage): ZodNumber;
	nonpositive(message?: errorUtil.ErrMessage): ZodNumber;
	nonnegative(message?: errorUtil.ErrMessage): ZodNumber;
	multipleOf(value: number, message?: errorUtil.ErrMessage): ZodNumber;
	step: (value: number, message?: errorUtil.ErrMessage) => ZodNumber;
	finite(message?: errorUtil.ErrMessage): ZodNumber;
	safe(message?: errorUtil.ErrMessage): ZodNumber;
	get minValue(): number | null;
	get maxValue(): number | null;
	get isInt(): boolean;
	get isFinite(): boolean;
}
type ZodBigIntCheck = {
	kind: "min";
	value: bigint;
	inclusive: boolean;
	message?: string | undefined;
} | {
	kind: "max";
	value: bigint;
	inclusive: boolean;
	message?: string | undefined;
} | {
	kind: "multipleOf";
	value: bigint;
	message?: string | undefined;
};
interface ZodBigIntDef extends ZodTypeDef {
	checks: ZodBigIntCheck[];
	typeName: ZodFirstPartyTypeKind.ZodBigInt;
	coerce: boolean;
}
declare class ZodBigInt extends ZodType<bigint, ZodBigIntDef, bigint> {
	_parse(input: ParseInput): ParseReturnType<bigint>;
	_getInvalidInput(input: ParseInput): INVALID;
	static create: (params?: RawCreateParams & {
		coerce?: boolean;
	}) => ZodBigInt;
	gte(value: bigint, message?: errorUtil.ErrMessage): ZodBigInt;
	min: (value: bigint, message?: errorUtil.ErrMessage) => ZodBigInt;
	gt(value: bigint, message?: errorUtil.ErrMessage): ZodBigInt;
	lte(value: bigint, message?: errorUtil.ErrMessage): ZodBigInt;
	max: (value: bigint, message?: errorUtil.ErrMessage) => ZodBigInt;
	lt(value: bigint, message?: errorUtil.ErrMessage): ZodBigInt;
	protected setLimit(kind: "min" | "max", value: bigint, inclusive: boolean, message?: string): ZodBigInt;
	_addCheck(check: ZodBigIntCheck): ZodBigInt;
	positive(message?: errorUtil.ErrMessage): ZodBigInt;
	negative(message?: errorUtil.ErrMessage): ZodBigInt;
	nonpositive(message?: errorUtil.ErrMessage): ZodBigInt;
	nonnegative(message?: errorUtil.ErrMessage): ZodBigInt;
	multipleOf(value: bigint, message?: errorUtil.ErrMessage): ZodBigInt;
	get minValue(): bigint | null;
	get maxValue(): bigint | null;
}
interface ZodBooleanDef extends ZodTypeDef {
	typeName: ZodFirstPartyTypeKind.ZodBoolean;
	coerce: boolean;
}
declare class ZodBoolean extends ZodType<boolean, ZodBooleanDef, boolean> {
	_parse(input: ParseInput): ParseReturnType<boolean>;
	static create: (params?: RawCreateParams & {
		coerce?: boolean;
	}) => ZodBoolean;
}
type ZodDateCheck = {
	kind: "min";
	value: number;
	message?: string | undefined;
} | {
	kind: "max";
	value: number;
	message?: string | undefined;
};
interface ZodDateDef extends ZodTypeDef {
	checks: ZodDateCheck[];
	coerce: boolean;
	typeName: ZodFirstPartyTypeKind.ZodDate;
}
declare class ZodDate extends ZodType<Date, ZodDateDef, Date> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	_addCheck(check: ZodDateCheck): ZodDate;
	min(minDate: Date, message?: errorUtil.ErrMessage): ZodDate;
	max(maxDate: Date, message?: errorUtil.ErrMessage): ZodDate;
	get minDate(): Date | null;
	get maxDate(): Date | null;
	static create: (params?: RawCreateParams & {
		coerce?: boolean;
	}) => ZodDate;
}
interface ZodSymbolDef extends ZodTypeDef {
	typeName: ZodFirstPartyTypeKind.ZodSymbol;
}
declare class ZodSymbol extends ZodType<symbol, ZodSymbolDef, symbol> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: (params?: RawCreateParams) => ZodSymbol;
}
interface ZodUndefinedDef extends ZodTypeDef {
	typeName: ZodFirstPartyTypeKind.ZodUndefined;
}
declare class ZodUndefined extends ZodType<undefined, ZodUndefinedDef, undefined> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	params?: RawCreateParams;
	static create: (params?: RawCreateParams) => ZodUndefined;
}
interface ZodNullDef extends ZodTypeDef {
	typeName: ZodFirstPartyTypeKind.ZodNull;
}
declare class ZodNull extends ZodType<null, ZodNullDef, null> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: (params?: RawCreateParams) => ZodNull;
}
interface ZodAnyDef extends ZodTypeDef {
	typeName: ZodFirstPartyTypeKind.ZodAny;
}
declare class ZodAny extends ZodType<any, ZodAnyDef, any> {
	_any: true;
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: (params?: RawCreateParams) => ZodAny;
}
interface ZodUnknownDef extends ZodTypeDef {
	typeName: ZodFirstPartyTypeKind.ZodUnknown;
}
declare class ZodUnknown extends ZodType<unknown, ZodUnknownDef, unknown> {
	_unknown: true;
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: (params?: RawCreateParams) => ZodUnknown;
}
interface ZodNeverDef extends ZodTypeDef {
	typeName: ZodFirstPartyTypeKind.ZodNever;
}
declare class ZodNever extends ZodType<never, ZodNeverDef, never> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: (params?: RawCreateParams) => ZodNever;
}
interface ZodVoidDef extends ZodTypeDef {
	typeName: ZodFirstPartyTypeKind.ZodVoid;
}
declare class ZodVoid extends ZodType<void, ZodVoidDef, void> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: (params?: RawCreateParams) => ZodVoid;
}
interface ZodArrayDef<T extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	type: T;
	typeName: ZodFirstPartyTypeKind.ZodArray;
	exactLength: {
		value: number;
		message?: string | undefined;
	} | null;
	minLength: {
		value: number;
		message?: string | undefined;
	} | null;
	maxLength: {
		value: number;
		message?: string | undefined;
	} | null;
}
type ArrayCardinality = "many" | "atleastone";
type arrayOutputType<T extends ZodTypeAny, Cardinality extends ArrayCardinality = "many"> = Cardinality extends "atleastone" ? [
	T["_output"],
	...T["_output"][]
] : T["_output"][];
declare class ZodArray<T extends ZodTypeAny, Cardinality extends ArrayCardinality = "many"> extends ZodType<arrayOutputType<T, Cardinality>, ZodArrayDef<T>, Cardinality extends "atleastone" ? [
	T["_input"],
	...T["_input"][]
] : T["_input"][]> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	get element(): T;
	min(minLength: number, message?: errorUtil.ErrMessage): this;
	max(maxLength: number, message?: errorUtil.ErrMessage): this;
	length(len: number, message?: errorUtil.ErrMessage): this;
	nonempty(message?: errorUtil.ErrMessage): ZodArray<T, "atleastone">;
	static create: <El extends ZodTypeAny>(schema: El, params?: RawCreateParams) => ZodArray<El>;
}
type ZodNonEmptyArray<T extends ZodTypeAny> = ZodArray<T, "atleastone">;
type UnknownKeysParam = "passthrough" | "strict" | "strip";
interface ZodObjectDef<T extends ZodRawShape = ZodRawShape, UnknownKeys extends UnknownKeysParam = UnknownKeysParam, Catchall extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	typeName: ZodFirstPartyTypeKind.ZodObject;
	shape: () => T;
	catchall: Catchall;
	unknownKeys: UnknownKeys;
}
type mergeTypes<A, B> = {
	[k in keyof A | keyof B]: k extends keyof B ? B[k] : k extends keyof A ? A[k] : never;
};
type objectOutputType<Shape extends ZodRawShape, Catchall extends ZodTypeAny, UnknownKeys extends UnknownKeysParam = UnknownKeysParam> = objectUtil.flatten<objectUtil.addQuestionMarks<baseObjectOutputType<Shape>>> & CatchallOutput<Catchall> & PassthroughType<UnknownKeys>;
type baseObjectOutputType<Shape extends ZodRawShape> = {
	[k in keyof Shape]: Shape[k]["_output"];
};
type objectInputType<Shape extends ZodRawShape, Catchall extends ZodTypeAny, UnknownKeys extends UnknownKeysParam = UnknownKeysParam> = objectUtil.flatten<baseObjectInputType<Shape>> & CatchallInput<Catchall> & PassthroughType<UnknownKeys>;
type baseObjectInputType<Shape extends ZodRawShape> = objectUtil.addQuestionMarks<{
	[k in keyof Shape]: Shape[k]["_input"];
}>;
type CatchallOutput<T extends ZodType> = ZodType extends T ? unknown : {
	[k: string]: T["_output"];
};
type CatchallInput<T extends ZodType> = ZodType extends T ? unknown : {
	[k: string]: T["_input"];
};
type PassthroughType<T extends UnknownKeysParam> = T extends "passthrough" ? {
	[k: string]: unknown;
} : unknown;
type deoptional<T extends ZodTypeAny> = T extends ZodOptional<infer U> ? deoptional<U> : T extends ZodNullable<infer U> ? ZodNullable<deoptional<U>> : T;
type SomeZodObject = ZodObject<ZodRawShape, UnknownKeysParam, ZodTypeAny>;
type noUnrecognized<Obj extends object, Shape extends object> = {
	[k in keyof Obj]: k extends keyof Shape ? Obj[k] : never;
};
declare class ZodObject<T extends ZodRawShape, UnknownKeys extends UnknownKeysParam = UnknownKeysParam, Catchall extends ZodTypeAny = ZodTypeAny, Output = objectOutputType<T, Catchall, UnknownKeys>, Input = objectInputType<T, Catchall, UnknownKeys>> extends ZodType<Output, ZodObjectDef<T, UnknownKeys, Catchall>, Input> {
	private _cached;
	_getCached(): {
		shape: T;
		keys: string[];
	};
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	get shape(): T;
	strict(message?: errorUtil.ErrMessage): ZodObject<T, "strict", Catchall>;
	strip(): ZodObject<T, "strip", Catchall>;
	passthrough(): ZodObject<T, "passthrough", Catchall>;
	/**
	 * @deprecated In most cases, this is no longer needed - unknown properties are now silently stripped.
	 * If you want to pass through unknown properties, use `.passthrough()` instead.
	 */
	nonstrict: () => ZodObject<T, "passthrough", Catchall>;
	extend<Augmentation extends ZodRawShape>(augmentation: Augmentation): ZodObject<objectUtil.extendShape<T, Augmentation>, UnknownKeys, Catchall>;
	/**
	 * @deprecated Use `.extend` instead
	 *  */
	augment: <Augmentation extends ZodRawShape>(augmentation: Augmentation) => ZodObject<objectUtil.extendShape<T, Augmentation>, UnknownKeys, Catchall>;
	/**
	 * Prior to zod@1.0.12 there was a bug in the
	 * inferred type of merged objects. Please
	 * upgrade if you are experiencing issues.
	 */
	merge<Incoming extends AnyZodObject, Augmentation extends Incoming["shape"]>(merging: Incoming): ZodObject<objectUtil.extendShape<T, Augmentation>, Incoming["_def"]["unknownKeys"], Incoming["_def"]["catchall"]>;
	setKey<Key extends string, Schema extends ZodTypeAny>(key: Key, schema: Schema): ZodObject<T & {
		[k in Key]: Schema;
	}, UnknownKeys, Catchall>;
	catchall<Index extends ZodTypeAny>(index: Index): ZodObject<T, UnknownKeys, Index>;
	pick<Mask extends util.Exactly<{
		[k in keyof T]?: true;
	}, Mask>>(mask: Mask): ZodObject<Pick<T, Extract<keyof T, keyof Mask>>, UnknownKeys, Catchall>;
	omit<Mask extends util.Exactly<{
		[k in keyof T]?: true;
	}, Mask>>(mask: Mask): ZodObject<Omit<T, keyof Mask>, UnknownKeys, Catchall>;
	/**
	 * @deprecated
	 */
	deepPartial(): partialUtil.DeepPartial<this>;
	partial(): ZodObject<{
		[k in keyof T]: ZodOptional<T[k]>;
	}, UnknownKeys, Catchall>;
	partial<Mask extends util.Exactly<{
		[k in keyof T]?: true;
	}, Mask>>(mask: Mask): ZodObject<objectUtil.noNever<{
		[k in keyof T]: k extends keyof Mask ? ZodOptional<T[k]> : T[k];
	}>, UnknownKeys, Catchall>;
	required(): ZodObject<{
		[k in keyof T]: deoptional<T[k]>;
	}, UnknownKeys, Catchall>;
	required<Mask extends util.Exactly<{
		[k in keyof T]?: true;
	}, Mask>>(mask: Mask): ZodObject<objectUtil.noNever<{
		[k in keyof T]: k extends keyof Mask ? deoptional<T[k]> : T[k];
	}>, UnknownKeys, Catchall>;
	keyof(): ZodEnum<enumUtil.UnionToTupleString<keyof T>>;
	static create: <Shape extends ZodRawShape>(shape: Shape, params?: RawCreateParams) => ZodObject<Shape, "strip", ZodTypeAny, objectOutputType<Shape, ZodTypeAny, "strip">, objectInputType<Shape, ZodTypeAny, "strip">>;
	static strictCreate: <Shape extends ZodRawShape>(shape: Shape, params?: RawCreateParams) => ZodObject<Shape, "strict">;
	static lazycreate: <Shape extends ZodRawShape>(shape: () => Shape, params?: RawCreateParams) => ZodObject<Shape, "strip">;
}
type AnyZodObject = ZodObject<any, any, any>;
type ZodUnionOptions = Readonly<[
	ZodTypeAny,
	...ZodTypeAny[]
]>;
interface ZodUnionDef<T extends ZodUnionOptions = Readonly<[
	ZodTypeAny,
	ZodTypeAny,
	...ZodTypeAny[]
]>> extends ZodTypeDef {
	options: T;
	typeName: ZodFirstPartyTypeKind.ZodUnion;
}
declare class ZodUnion<T extends ZodUnionOptions> extends ZodType<T[number]["_output"], ZodUnionDef<T>, T[number]["_input"]> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	get options(): T;
	static create: <Options extends Readonly<[
		ZodTypeAny,
		ZodTypeAny,
		...ZodTypeAny[]
	]>>(types: Options, params?: RawCreateParams) => ZodUnion<Options>;
}
type ZodDiscriminatedUnionOption<Discriminator extends string> = ZodObject<{
	[key in Discriminator]: ZodTypeAny;
} & ZodRawShape, UnknownKeysParam, ZodTypeAny>;
interface ZodDiscriminatedUnionDef<Discriminator extends string, Options extends readonly ZodDiscriminatedUnionOption<string>[] = ZodDiscriminatedUnionOption<string>[]> extends ZodTypeDef {
	discriminator: Discriminator;
	options: Options;
	optionsMap: Map<Primitive, ZodDiscriminatedUnionOption<any>>;
	typeName: ZodFirstPartyTypeKind.ZodDiscriminatedUnion;
}
declare class ZodDiscriminatedUnion<Discriminator extends string, Options extends readonly ZodDiscriminatedUnionOption<Discriminator>[]> extends ZodType<output<Options[number]>, ZodDiscriminatedUnionDef<Discriminator, Options>, input<Options[number]>> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	get discriminator(): Discriminator;
	get options(): Options;
	get optionsMap(): Map<Primitive, ZodDiscriminatedUnionOption<any>>;
	/**
	 * The constructor of the discriminated union schema. Its behaviour is very similar to that of the normal z.union() constructor.
	 * However, it only allows a union of objects, all of which need to share a discriminator property. This property must
	 * have a different value for each object in the union.
	 * @param discriminator the name of the discriminator property
	 * @param types an array of object schemas
	 * @param params
	 */
	static create<Discriminator extends string, Types extends readonly [
		ZodDiscriminatedUnionOption<Discriminator>,
		...ZodDiscriminatedUnionOption<Discriminator>[]
	]>(discriminator: Discriminator, options: Types, params?: RawCreateParams): ZodDiscriminatedUnion<Discriminator, Types>;
}
interface ZodIntersectionDef<T extends ZodTypeAny = ZodTypeAny, U extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	left: T;
	right: U;
	typeName: ZodFirstPartyTypeKind.ZodIntersection;
}
declare class ZodIntersection<T extends ZodTypeAny, U extends ZodTypeAny> extends ZodType<T["_output"] & U["_output"], ZodIntersectionDef<T, U>, T["_input"] & U["_input"]> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: <TSchema extends ZodTypeAny, USchema extends ZodTypeAny>(left: TSchema, right: USchema, params?: RawCreateParams) => ZodIntersection<TSchema, USchema>;
}
type ZodTupleItems = [
	ZodTypeAny,
	...ZodTypeAny[]
];
type AssertArray<T> = T extends any[] ? T : never;
type OutputTypeOfTuple<T extends ZodTupleItems | [
]> = AssertArray<{
	[k in keyof T]: T[k] extends ZodType<any, any, any> ? T[k]["_output"] : never;
}>;
type OutputTypeOfTupleWithRest<T extends ZodTupleItems | [
], Rest extends ZodTypeAny | null = null> = Rest extends ZodTypeAny ? [
	...OutputTypeOfTuple<T>,
	...Rest["_output"][]
] : OutputTypeOfTuple<T>;
type InputTypeOfTuple<T extends ZodTupleItems | [
]> = AssertArray<{
	[k in keyof T]: T[k] extends ZodType<any, any, any> ? T[k]["_input"] : never;
}>;
type InputTypeOfTupleWithRest<T extends ZodTupleItems | [
], Rest extends ZodTypeAny | null = null> = Rest extends ZodTypeAny ? [
	...InputTypeOfTuple<T>,
	...Rest["_input"][]
] : InputTypeOfTuple<T>;
interface ZodTupleDef<T extends ZodTupleItems | [
] = ZodTupleItems, Rest extends ZodTypeAny | null = null> extends ZodTypeDef {
	items: T;
	rest: Rest;
	typeName: ZodFirstPartyTypeKind.ZodTuple;
}
type AnyZodTuple = ZodTuple<[
	ZodTypeAny,
	...ZodTypeAny[]
] | [
], ZodTypeAny | null>;
declare class ZodTuple<T extends ZodTupleItems | [
] = ZodTupleItems, Rest extends ZodTypeAny | null = null> extends ZodType<OutputTypeOfTupleWithRest<T, Rest>, ZodTupleDef<T, Rest>, InputTypeOfTupleWithRest<T, Rest>> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	get items(): T;
	rest<RestSchema extends ZodTypeAny>(rest: RestSchema): ZodTuple<T, RestSchema>;
	static create: <Items extends [
		ZodTypeAny,
		...ZodTypeAny[]
	] | [
	]>(schemas: Items, params?: RawCreateParams) => ZodTuple<Items, null>;
}
interface ZodRecordDef<Key extends KeySchema = ZodString, Value extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	valueType: Value;
	keyType: Key;
	typeName: ZodFirstPartyTypeKind.ZodRecord;
}
type KeySchema = ZodType<string | number | symbol, any, any>;
type RecordType<K extends string | number | symbol, V> = [
	string
] extends [
	K
] ? Record<K, V> : [
	number
] extends [
	K
] ? Record<K, V> : [
	symbol
] extends [
	K
] ? Record<K, V> : [
	BRAND<string | number | symbol>
] extends [
	K
] ? Record<K, V> : Partial<Record<K, V>>;
declare class ZodRecord<Key extends KeySchema = ZodString, Value extends ZodTypeAny = ZodTypeAny> extends ZodType<RecordType<Key["_output"], Value["_output"]>, ZodRecordDef<Key, Value>, RecordType<Key["_input"], Value["_input"]>> {
	get keySchema(): Key;
	get valueSchema(): Value;
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	get element(): Value;
	static create<Value extends ZodTypeAny>(valueType: Value, params?: RawCreateParams): ZodRecord<ZodString, Value>;
	static create<Keys extends KeySchema, Value extends ZodTypeAny>(keySchema: Keys, valueType: Value, params?: RawCreateParams): ZodRecord<Keys, Value>;
}
interface ZodMapDef<Key extends ZodTypeAny = ZodTypeAny, Value extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	valueType: Value;
	keyType: Key;
	typeName: ZodFirstPartyTypeKind.ZodMap;
}
declare class ZodMap<Key extends ZodTypeAny = ZodTypeAny, Value extends ZodTypeAny = ZodTypeAny> extends ZodType<Map<Key["_output"], Value["_output"]>, ZodMapDef<Key, Value>, Map<Key["_input"], Value["_input"]>> {
	get keySchema(): Key;
	get valueSchema(): Value;
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: <KeySchema extends ZodTypeAny = ZodTypeAny, ValueSchema extends ZodTypeAny = ZodTypeAny>(keyType: KeySchema, valueType: ValueSchema, params?: RawCreateParams) => ZodMap<KeySchema, ValueSchema>;
}
interface ZodSetDef<Value extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	valueType: Value;
	typeName: ZodFirstPartyTypeKind.ZodSet;
	minSize: {
		value: number;
		message?: string | undefined;
	} | null;
	maxSize: {
		value: number;
		message?: string | undefined;
	} | null;
}
declare class ZodSet<Value extends ZodTypeAny = ZodTypeAny> extends ZodType<Set<Value["_output"]>, ZodSetDef<Value>, Set<Value["_input"]>> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	min(minSize: number, message?: errorUtil.ErrMessage): this;
	max(maxSize: number, message?: errorUtil.ErrMessage): this;
	size(size: number, message?: errorUtil.ErrMessage): this;
	nonempty(message?: errorUtil.ErrMessage): ZodSet<Value>;
	static create: <ValueSchema extends ZodTypeAny = ZodTypeAny>(valueType: ValueSchema, params?: RawCreateParams) => ZodSet<ValueSchema>;
}
interface ZodFunctionDef<Args extends ZodTuple<any, any> = ZodTuple<any, any>, Returns extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	args: Args;
	returns: Returns;
	typeName: ZodFirstPartyTypeKind.ZodFunction;
}
type OuterTypeOfFunction<Args extends ZodTuple<any, any>, Returns extends ZodTypeAny> = Args["_input"] extends Array<any> ? (...args: Args["_input"]) => Returns["_output"] : never;
type InnerTypeOfFunction<Args extends ZodTuple<any, any>, Returns extends ZodTypeAny> = Args["_output"] extends Array<any> ? (...args: Args["_output"]) => Returns["_input"] : never;
declare class ZodFunction<Args extends ZodTuple<any, any>, Returns extends ZodTypeAny> extends ZodType<OuterTypeOfFunction<Args, Returns>, ZodFunctionDef<Args, Returns>, InnerTypeOfFunction<Args, Returns>> {
	_parse(input: ParseInput): ParseReturnType<any>;
	parameters(): Args;
	returnType(): Returns;
	args<Items extends Parameters<(typeof ZodTuple)["create"]>[0]>(...items: Items): ZodFunction<ZodTuple<Items, ZodUnknown>, Returns>;
	returns<NewReturnType extends ZodType<any, any, any>>(returnType: NewReturnType): ZodFunction<Args, NewReturnType>;
	implement<F extends InnerTypeOfFunction<Args, Returns>>(func: F): ReturnType<F> extends Returns["_output"] ? (...args: Args["_input"]) => ReturnType<F> : OuterTypeOfFunction<Args, Returns>;
	strictImplement(func: InnerTypeOfFunction<Args, Returns>): InnerTypeOfFunction<Args, Returns>;
	validate: <F extends InnerTypeOfFunction<Args, Returns>>(func: F) => ReturnType<F> extends Returns["_output"] ? (...args: Args["_input"]) => ReturnType<F> : OuterTypeOfFunction<Args, Returns>;
	static create(): ZodFunction<ZodTuple<[
	], ZodUnknown>, ZodUnknown>;
	static create<T extends AnyZodTuple = ZodTuple<[
	], ZodUnknown>>(args: T): ZodFunction<T, ZodUnknown>;
	static create<T extends AnyZodTuple, U extends ZodTypeAny>(args: T, returns: U): ZodFunction<T, U>;
	static create<T extends AnyZodTuple = ZodTuple<[
	], ZodUnknown>, U extends ZodTypeAny = ZodUnknown>(args: T, returns: U, params?: RawCreateParams): ZodFunction<T, U>;
}
interface ZodLazyDef<T extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	getter: () => T;
	typeName: ZodFirstPartyTypeKind.ZodLazy;
}
declare class ZodLazy<T extends ZodTypeAny> extends ZodType<output<T>, ZodLazyDef<T>, input<T>> {
	get schema(): T;
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: <Inner extends ZodTypeAny>(getter: () => Inner, params?: RawCreateParams) => ZodLazy<Inner>;
}
interface ZodLiteralDef<T = any> extends ZodTypeDef {
	value: T;
	typeName: ZodFirstPartyTypeKind.ZodLiteral;
}
declare class ZodLiteral<T> extends ZodType<T, ZodLiteralDef<T>, T> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	get value(): T;
	static create: <Value extends Primitive>(value: Value, params?: RawCreateParams) => ZodLiteral<Value>;
}
type ArrayKeys = keyof any[];
type Indices<T> = Exclude<keyof T, ArrayKeys>;
type EnumValues<T extends string = string> = readonly [
	T,
	...T[]
];
type Values<T extends EnumValues> = {
	[k in T[number]]: k;
};
interface ZodEnumDef<T extends EnumValues = EnumValues> extends ZodTypeDef {
	values: T;
	typeName: ZodFirstPartyTypeKind.ZodEnum;
}
type Writeable<T> = {
	-readonly [P in keyof T]: T[P];
};
type FilterEnum<Values, ToExclude> = Values extends [
] ? [
] : Values extends [
	infer Head,
	...infer Rest
] ? Head extends ToExclude ? FilterEnum<Rest, ToExclude> : [
	Head,
	...FilterEnum<Rest, ToExclude>
] : never;
type typecast<A, T> = A extends T ? A : never;
declare function createZodEnum<U extends string, T extends Readonly<[
	U,
	...U[]
]>>(values: T, params?: RawCreateParams): ZodEnum<Writeable<T>>;
declare function createZodEnum<U extends string, T extends [
	U,
	...U[]
]>(values: T, params?: RawCreateParams): ZodEnum<T>;
declare class ZodEnum<T extends [
	string,
	...string[]
]> extends ZodType<T[number], ZodEnumDef<T>, T[number]> {
	_cache: Set<T[number]> | undefined;
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	get options(): T;
	get enum(): Values<T>;
	get Values(): Values<T>;
	get Enum(): Values<T>;
	extract<ToExtract extends readonly [
		T[number],
		...T[number][]
	]>(values: ToExtract, newDef?: RawCreateParams): ZodEnum<Writeable<ToExtract>>;
	exclude<ToExclude extends readonly [
		T[number],
		...T[number][]
	]>(values: ToExclude, newDef?: RawCreateParams): ZodEnum<typecast<Writeable<FilterEnum<T, ToExclude[number]>>, [
		string,
		...string[]
	]>>;
	static create: typeof createZodEnum;
}
interface ZodNativeEnumDef<T extends EnumLike = EnumLike> extends ZodTypeDef {
	values: T;
	typeName: ZodFirstPartyTypeKind.ZodNativeEnum;
}
type EnumLike = {
	[k: string]: string | number;
	[nu: number]: string;
};
declare class ZodNativeEnum<T extends EnumLike> extends ZodType<T[keyof T], ZodNativeEnumDef<T>, T[keyof T]> {
	_cache: Set<T[keyof T]> | undefined;
	_parse(input: ParseInput): ParseReturnType<T[keyof T]>;
	get enum(): T;
	static create: <Elements extends EnumLike>(values: Elements, params?: RawCreateParams) => ZodNativeEnum<Elements>;
}
interface ZodPromiseDef<T extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	type: T;
	typeName: ZodFirstPartyTypeKind.ZodPromise;
}
declare class ZodPromise<T extends ZodTypeAny> extends ZodType<Promise<T["_output"]>, ZodPromiseDef<T>, Promise<T["_input"]>> {
	unwrap(): T;
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: <Inner extends ZodTypeAny>(schema: Inner, params?: RawCreateParams) => ZodPromise<Inner>;
}
type Refinement<T> = (arg: T, ctx: RefinementCtx) => any;
type SuperRefinement<T> = (arg: T, ctx: RefinementCtx) => void | Promise<void>;
type RefinementEffect<T> = {
	type: "refinement";
	refinement: (arg: T, ctx: RefinementCtx) => any;
};
type TransformEffect<T> = {
	type: "transform";
	transform: (arg: T, ctx: RefinementCtx) => any;
};
type PreprocessEffect<T> = {
	type: "preprocess";
	transform: (arg: T, ctx: RefinementCtx) => any;
};
type Effect<T> = RefinementEffect<T> | TransformEffect<T> | PreprocessEffect<T>;
interface ZodEffectsDef<T extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	schema: T;
	typeName: ZodFirstPartyTypeKind.ZodEffects;
	effect: Effect<any>;
}
declare class ZodEffects<T extends ZodTypeAny, Output = output<T>, Input = input<T>> extends ZodType<Output, ZodEffectsDef<T>, Input> {
	innerType(): T;
	sourceType(): T;
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: <I extends ZodTypeAny>(schema: I, effect: Effect<I["_output"]>, params?: RawCreateParams) => ZodEffects<I, I["_output"]>;
	static createWithPreprocess: <I extends ZodTypeAny>(preprocess: (arg: unknown, ctx: RefinementCtx) => unknown, schema: I, params?: RawCreateParams) => ZodEffects<I, I["_output"], unknown>;
}
interface ZodOptionalDef<T extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	innerType: T;
	typeName: ZodFirstPartyTypeKind.ZodOptional;
}
type ZodOptionalType<T extends ZodTypeAny> = ZodOptional<T>;
declare class ZodOptional<T extends ZodTypeAny> extends ZodType<T["_output"] | undefined, ZodOptionalDef<T>, T["_input"] | undefined> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	unwrap(): T;
	static create: <Inner extends ZodTypeAny>(type: Inner, params?: RawCreateParams) => ZodOptional<Inner>;
}
interface ZodNullableDef<T extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	innerType: T;
	typeName: ZodFirstPartyTypeKind.ZodNullable;
}
type ZodNullableType<T extends ZodTypeAny> = ZodNullable<T>;
declare class ZodNullable<T extends ZodTypeAny> extends ZodType<T["_output"] | null, ZodNullableDef<T>, T["_input"] | null> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	unwrap(): T;
	static create: <Inner extends ZodTypeAny>(type: Inner, params?: RawCreateParams) => ZodNullable<Inner>;
}
interface ZodDefaultDef<T extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	innerType: T;
	defaultValue: () => util.noUndefined<T["_input"]>;
	typeName: ZodFirstPartyTypeKind.ZodDefault;
}
declare class ZodDefault<T extends ZodTypeAny> extends ZodType<util.noUndefined<T["_output"]>, ZodDefaultDef<T>, T["_input"] | undefined> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	removeDefault(): T;
	static create: <Inner extends ZodTypeAny>(type: Inner, params: RawCreateParams & {
		default: Inner["_input"] | (() => util.noUndefined<Inner["_input"]>);
	}) => ZodDefault<Inner>;
}
interface ZodCatchDef<T extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	innerType: T;
	catchValue: (ctx: {
		error: ZodError;
		input: unknown;
	}) => T["_input"];
	typeName: ZodFirstPartyTypeKind.ZodCatch;
}
declare class ZodCatch<T extends ZodTypeAny> extends ZodType<T["_output"], ZodCatchDef<T>, unknown> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	removeCatch(): T;
	static create: <Inner extends ZodTypeAny>(type: Inner, params: RawCreateParams & {
		catch: Inner["_output"] | (() => Inner["_output"]);
	}) => ZodCatch<Inner>;
}
interface ZodNaNDef extends ZodTypeDef {
	typeName: ZodFirstPartyTypeKind.ZodNaN;
}
declare class ZodNaN extends ZodType<number, ZodNaNDef, number> {
	_parse(input: ParseInput): ParseReturnType<any>;
	static create: (params?: RawCreateParams) => ZodNaN;
}
interface ZodBrandedDef<T extends ZodTypeAny> extends ZodTypeDef {
	type: T;
	typeName: ZodFirstPartyTypeKind.ZodBranded;
}
declare const BRAND: unique symbol;
type BRAND<T extends string | number | symbol> = {
	[BRAND]: {
		[k in T]: true;
	};
};
declare class ZodBranded<T extends ZodTypeAny, B extends string | number | symbol> extends ZodType<T["_output"] & BRAND<B>, ZodBrandedDef<T>, T["_input"]> {
	_parse(input: ParseInput): ParseReturnType<any>;
	unwrap(): T;
}
interface ZodPipelineDef<A extends ZodTypeAny, B extends ZodTypeAny> extends ZodTypeDef {
	in: A;
	out: B;
	typeName: ZodFirstPartyTypeKind.ZodPipeline;
}
declare class ZodPipeline<A extends ZodTypeAny, B extends ZodTypeAny> extends ZodType<B["_output"], ZodPipelineDef<A, B>, A["_input"]> {
	_parse(input: ParseInput): ParseReturnType<any>;
	static create<ASchema extends ZodTypeAny, BSchema extends ZodTypeAny>(a: ASchema, b: BSchema): ZodPipeline<ASchema, BSchema>;
}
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
interface ZodReadonlyDef<T extends ZodTypeAny = ZodTypeAny> extends ZodTypeDef {
	innerType: T;
	typeName: ZodFirstPartyTypeKind.ZodReadonly;
}
declare class ZodReadonly<T extends ZodTypeAny> extends ZodType<MakeReadonly<T["_output"]>, ZodReadonlyDef<T>, MakeReadonly<T["_input"]>> {
	_parse(input: ParseInput): ParseReturnType<this["_output"]>;
	static create: <Inner extends ZodTypeAny>(type: Inner, params?: RawCreateParams) => ZodReadonly<Inner>;
	unwrap(): T;
}
type CustomParams = CustomErrorParams & {
	fatal?: boolean;
};
declare function custom<T>(check?: (data: any) => any, _params?: string | CustomParams | ((input: any) => CustomParams), 
/**
 * @deprecated
 *
 * Pass `fatal` into the params object instead:
 *
 * ```ts
 * z.string().custom((val) => val.length > 5, { fatal: false })
 * ```
 *
 */
fatal?: boolean): ZodType<T, ZodTypeDef, T>;
declare const late: {
	object: <Shape extends ZodRawShape>(shape: () => Shape, params?: RawCreateParams) => ZodObject<Shape, "strip">;
};
declare enum ZodFirstPartyTypeKind {
	ZodString = "ZodString",
	ZodNumber = "ZodNumber",
	ZodNaN = "ZodNaN",
	ZodBigInt = "ZodBigInt",
	ZodBoolean = "ZodBoolean",
	ZodDate = "ZodDate",
	ZodSymbol = "ZodSymbol",
	ZodUndefined = "ZodUndefined",
	ZodNull = "ZodNull",
	ZodAny = "ZodAny",
	ZodUnknown = "ZodUnknown",
	ZodNever = "ZodNever",
	ZodVoid = "ZodVoid",
	ZodArray = "ZodArray",
	ZodObject = "ZodObject",
	ZodUnion = "ZodUnion",
	ZodDiscriminatedUnion = "ZodDiscriminatedUnion",
	ZodIntersection = "ZodIntersection",
	ZodTuple = "ZodTuple",
	ZodRecord = "ZodRecord",
	ZodMap = "ZodMap",
	ZodSet = "ZodSet",
	ZodFunction = "ZodFunction",
	ZodLazy = "ZodLazy",
	ZodLiteral = "ZodLiteral",
	ZodEnum = "ZodEnum",
	ZodEffects = "ZodEffects",
	ZodNativeEnum = "ZodNativeEnum",
	ZodOptional = "ZodOptional",
	ZodNullable = "ZodNullable",
	ZodDefault = "ZodDefault",
	ZodCatch = "ZodCatch",
	ZodPromise = "ZodPromise",
	ZodBranded = "ZodBranded",
	ZodPipeline = "ZodPipeline",
	ZodReadonly = "ZodReadonly"
}
type ZodFirstPartySchemaTypes = ZodString | ZodNumber | ZodNaN | ZodBigInt | ZodBoolean | ZodDate | ZodUndefined | ZodNull | ZodAny | ZodUnknown | ZodNever | ZodVoid | ZodArray<any, any> | ZodObject<any, any, any> | ZodUnion<any> | ZodDiscriminatedUnion<any, any> | ZodIntersection<any, any> | ZodTuple<any, any> | ZodRecord<any, any> | ZodMap<any> | ZodSet<any> | ZodFunction<any, any> | ZodLazy<any> | ZodLiteral<any> | ZodEnum<any> | ZodEffects<any, any, any> | ZodNativeEnum<any> | ZodOptional<any> | ZodNullable<any> | ZodDefault<any> | ZodCatch<any> | ZodPromise<any> | ZodBranded<any, any> | ZodPipeline<any, any> | ZodReadonly<any> | ZodSymbol;
declare abstract class Class {
	constructor(..._: any[]);
}
declare const instanceOfType: <T extends typeof Class>(cls: T, params?: CustomParams) => ZodType<InstanceType<T>, ZodTypeDef, InstanceType<T>>;
declare const stringType: (params?: RawCreateParams & {
	coerce?: true;
}) => ZodString;
declare const numberType: (params?: RawCreateParams & {
	coerce?: boolean;
}) => ZodNumber;
declare const nanType: (params?: RawCreateParams) => ZodNaN;
declare const bigIntType: (params?: RawCreateParams & {
	coerce?: boolean;
}) => ZodBigInt;
declare const booleanType: (params?: RawCreateParams & {
	coerce?: boolean;
}) => ZodBoolean;
declare const dateType: (params?: RawCreateParams & {
	coerce?: boolean;
}) => ZodDate;
declare const symbolType: (params?: RawCreateParams) => ZodSymbol;
declare const undefinedType: (params?: RawCreateParams) => ZodUndefined;
declare const nullType: (params?: RawCreateParams) => ZodNull;
declare const anyType: (params?: RawCreateParams) => ZodAny;
declare const unknownType: (params?: RawCreateParams) => ZodUnknown;
declare const neverType: (params?: RawCreateParams) => ZodNever;
declare const voidType: (params?: RawCreateParams) => ZodVoid;
declare const arrayType: <El extends ZodTypeAny>(schema: El, params?: RawCreateParams) => ZodArray<El>;
declare const objectType: <Shape extends ZodRawShape>(shape: Shape, params?: RawCreateParams) => ZodObject<Shape, "strip", ZodTypeAny, objectOutputType<Shape, ZodTypeAny, "strip">, objectInputType<Shape, ZodTypeAny, "strip">>;
declare const strictObjectType: <Shape extends ZodRawShape>(shape: Shape, params?: RawCreateParams) => ZodObject<Shape, "strict">;
declare const unionType: <Options extends Readonly<[
	ZodTypeAny,
	ZodTypeAny,
	...ZodTypeAny[]
]>>(types: Options, params?: RawCreateParams) => ZodUnion<Options>;
declare const discriminatedUnionType: typeof ZodDiscriminatedUnion.create;
declare const intersectionType: <TSchema extends ZodTypeAny, USchema extends ZodTypeAny>(left: TSchema, right: USchema, params?: RawCreateParams) => ZodIntersection<TSchema, USchema>;
declare const tupleType: <Items extends [
	ZodTypeAny,
	...ZodTypeAny[]
] | [
]>(schemas: Items, params?: RawCreateParams) => ZodTuple<Items, null>;
declare const recordType: typeof ZodRecord.create;
declare const mapType: <KeySchema extends ZodTypeAny = ZodTypeAny, ValueSchema extends ZodTypeAny = ZodTypeAny>(keyType: KeySchema, valueType: ValueSchema, params?: RawCreateParams) => ZodMap<KeySchema, ValueSchema>;
declare const setType: <ValueSchema extends ZodTypeAny = ZodTypeAny>(valueType: ValueSchema, params?: RawCreateParams) => ZodSet<ValueSchema>;
declare const functionType: typeof ZodFunction.create;
declare const lazyType: <Inner extends ZodTypeAny>(getter: () => Inner, params?: RawCreateParams) => ZodLazy<Inner>;
declare const literalType: <Value extends Primitive>(value: Value, params?: RawCreateParams) => ZodLiteral<Value>;
declare const enumType: typeof createZodEnum;
declare const nativeEnumType: <Elements extends EnumLike>(values: Elements, params?: RawCreateParams) => ZodNativeEnum<Elements>;
declare const promiseType: <Inner extends ZodTypeAny>(schema: Inner, params?: RawCreateParams) => ZodPromise<Inner>;
declare const effectsType: <I extends ZodTypeAny>(schema: I, effect: Effect<I["_output"]>, params?: RawCreateParams) => ZodEffects<I, I["_output"]>;
declare const optionalType: <Inner extends ZodTypeAny>(type: Inner, params?: RawCreateParams) => ZodOptional<Inner>;
declare const nullableType: <Inner extends ZodTypeAny>(type: Inner, params?: RawCreateParams) => ZodNullable<Inner>;
declare const preprocessType: <I extends ZodTypeAny>(preprocess: (arg: unknown, ctx: RefinementCtx) => unknown, schema: I, params?: RawCreateParams) => ZodEffects<I, I["_output"], unknown>;
declare const pipelineType: typeof ZodPipeline.create;
declare const ostring: () => ZodOptional<ZodString>;
declare const onumber: () => ZodOptional<ZodNumber>;
declare const oboolean: () => ZodOptional<ZodBoolean>;
declare const coerce: {
	string: (typeof ZodString)["create"];
	number: (typeof ZodNumber)["create"];
	boolean: (typeof ZodBoolean)["create"];
	bigint: (typeof ZodBigInt)["create"];
	date: (typeof ZodDate)["create"];
};
declare const NEVER: never;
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
	type: z.ZodEnum<[
		"url",
		"file",
		"folder",
		"item",
		"outlook",
		"note"
	]>;
	target: z.ZodString;
	label: z.ZodOptional<z.ZodString>;
	addedAt: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
	type: "url" | "item" | "file" | "folder" | "outlook" | "note";
	target: string;
	label?: string | undefined;
	addedAt?: string | undefined;
}, {
	type: "url" | "item" | "file" | "folder" | "outlook" | "note";
	target: string;
	label?: string | undefined;
	addedAt?: string | undefined;
}>;
declare const AttachmentShape: z.ZodObject<{
	path: z.ZodString;
	title: z.ZodOptional<z.ZodString>;
	bytes: z.ZodOptional<z.ZodNumber>;
	addedAt: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
	path: string;
	title?: string | undefined;
	addedAt?: string | undefined;
	bytes?: number | undefined;
}, {
	path: string;
	title?: string | undefined;
	addedAt?: string | undefined;
	bytes?: number | undefined;
}>;
declare const CommentShape: z.ZodObject<{
	author: z.ZodDefault<z.ZodString>;
	at: z.ZodString;
	body: z.ZodString;
}, "strip", z.ZodTypeAny, {
	author: string;
	at: string;
	body: string;
}, {
	at: string;
	body: string;
	author?: string | undefined;
}>;
declare const ItemFrontmatterShape: z.ZodObject<{
	id: z.ZodString;
	key: z.ZodString;
	project: z.ZodString;
	type: z.ZodEnum<[
		"epic",
		"story",
		"task",
		"bug",
		"subtask"
	]>;
	summary: z.ZodString;
	status: z.ZodDefault<z.ZodEnum<[
		"todo",
		"in_progress",
		"in_review",
		"blocked",
		"done",
		"disregard"
	]>>;
	priority: z.ZodDefault<z.ZodEnum<[
		"highest",
		"high",
		"medium",
		"low",
		"lowest"
	]>>;
	parent: z.ZodOptional<z.ZodString>;
	category: z.ZodOptional<z.ZodString>;
	labels: z.ZodDefault<z.ZodArray<z.ZodString, "many">>;
	components: z.ZodDefault<z.ZodArray<z.ZodString, "many">>;
	assignee: z.ZodOptional<z.ZodString>;
	reporter: z.ZodOptional<z.ZodString>;
	startDate: z.ZodOptional<z.ZodString>;
	dueDate: z.ZodOptional<z.ZodString>;
	estimate: z.ZodOptional<z.ZodNumber>;
	cadence: z.ZodDefault<z.ZodEnum<[
		"daily",
		"weekly",
		"monthly",
		"quarterly",
		"none"
	]>>;
	completions: z.ZodDefault<z.ZodArray<z.ZodString, "many">>;
	rank: z.ZodOptional<z.ZodNumber>;
	dependsOn: z.ZodEffects<z.ZodDefault<z.ZodArray<z.ZodString, "many">>, string[], unknown>;
	links: z.ZodDefault<z.ZodArray<z.ZodObject<{
		type: z.ZodEnum<[
			"url",
			"file",
			"folder",
			"item",
			"outlook",
			"note"
		]>;
		target: z.ZodString;
		label: z.ZodOptional<z.ZodString>;
		addedAt: z.ZodOptional<z.ZodString>;
	}, "strip", z.ZodTypeAny, {
		type: "url" | "item" | "file" | "folder" | "outlook" | "note";
		target: string;
		label?: string | undefined;
		addedAt?: string | undefined;
	}, {
		type: "url" | "item" | "file" | "folder" | "outlook" | "note";
		target: string;
		label?: string | undefined;
		addedAt?: string | undefined;
	}>, "many">>;
	attachments: z.ZodDefault<z.ZodArray<z.ZodObject<{
		path: z.ZodString;
		title: z.ZodOptional<z.ZodString>;
		bytes: z.ZodOptional<z.ZodNumber>;
		addedAt: z.ZodOptional<z.ZodString>;
	}, "strip", z.ZodTypeAny, {
		path: string;
		title?: string | undefined;
		addedAt?: string | undefined;
		bytes?: number | undefined;
	}, {
		path: string;
		title?: string | undefined;
		addedAt?: string | undefined;
		bytes?: number | undefined;
	}>, "many">>;
	comments: z.ZodDefault<z.ZodArray<z.ZodObject<{
		author: z.ZodDefault<z.ZodString>;
		at: z.ZodString;
		body: z.ZodString;
	}, "strip", z.ZodTypeAny, {
		author: string;
		at: string;
		body: string;
	}, {
		at: string;
		body: string;
		author?: string | undefined;
	}>, "many">>;
	sync: z.ZodDefault<z.ZodObject<{
		jiraKey: z.ZodOptional<z.ZodString>;
		jiraId: z.ZodOptional<z.ZodString>;
		lastPushedAt: z.ZodOptional<z.ZodString>;
		contentHash: z.ZodOptional<z.ZodString>;
		state: z.ZodDefault<z.ZodEnum<[
			"never",
			"pending",
			"pushed",
			"drifted"
		]>>;
	}, "strip", z.ZodTypeAny, {
		state: "never" | "pending" | "pushed" | "drifted";
		jiraKey?: string | undefined;
		jiraId?: string | undefined;
		lastPushedAt?: string | undefined;
		contentHash?: string | undefined;
	}, {
		jiraKey?: string | undefined;
		jiraId?: string | undefined;
		lastPushedAt?: string | undefined;
		contentHash?: string | undefined;
		state?: "never" | "pending" | "pushed" | "drifted" | undefined;
	}>>;
	created: z.ZodString;
	updated: z.ZodString;
}, "strip", z.ZodTypeAny, {
	summary: string;
	type: "epic" | "story" | "task" | "bug" | "subtask";
	status: "done" | "disregard" | "todo" | "in_progress" | "in_review" | "blocked";
	priority: "highest" | "high" | "medium" | "low" | "lowest";
	cadence: "daily" | "weekly" | "monthly" | "quarterly" | "none";
	labels: string[];
	project: string;
	id: string;
	key: string;
	components: string[];
	completions: string[];
	dependsOn: string[];
	links: {
		type: "url" | "item" | "file" | "folder" | "outlook" | "note";
		target: string;
		label?: string | undefined;
		addedAt?: string | undefined;
	}[];
	attachments: {
		path: string;
		title?: string | undefined;
		addedAt?: string | undefined;
		bytes?: number | undefined;
	}[];
	comments: {
		author: string;
		at: string;
		body: string;
	}[];
	sync: {
		state: "never" | "pending" | "pushed" | "drifted";
		jiraKey?: string | undefined;
		jiraId?: string | undefined;
		lastPushedAt?: string | undefined;
		contentHash?: string | undefined;
	};
	created: string;
	updated: string;
	parent?: string | undefined;
	category?: string | undefined;
	assignee?: string | undefined;
	reporter?: string | undefined;
	estimate?: number | undefined;
	startDate?: string | undefined;
	dueDate?: string | undefined;
	rank?: number | undefined;
}, {
	summary: string;
	type: "epic" | "story" | "task" | "bug" | "subtask";
	project: string;
	id: string;
	key: string;
	created: string;
	updated: string;
	status?: "done" | "disregard" | "todo" | "in_progress" | "in_review" | "blocked" | undefined;
	priority?: "highest" | "high" | "medium" | "low" | "lowest" | undefined;
	parent?: string | undefined;
	category?: string | undefined;
	assignee?: string | undefined;
	reporter?: string | undefined;
	cadence?: "daily" | "weekly" | "monthly" | "quarterly" | "none" | undefined;
	labels?: string[] | undefined;
	estimate?: number | undefined;
	components?: string[] | undefined;
	startDate?: string | undefined;
	dueDate?: string | undefined;
	completions?: string[] | undefined;
	rank?: number | undefined;
	dependsOn?: unknown;
	links?: {
		type: "url" | "item" | "file" | "folder" | "outlook" | "note";
		target: string;
		label?: string | undefined;
		addedAt?: string | undefined;
	}[] | undefined;
	attachments?: {
		path: string;
		title?: string | undefined;
		addedAt?: string | undefined;
		bytes?: number | undefined;
	}[] | undefined;
	comments?: {
		at: string;
		body: string;
		author?: string | undefined;
	}[] | undefined;
	sync?: {
		jiraKey?: string | undefined;
		jiraId?: string | undefined;
		lastPushedAt?: string | undefined;
		contentHash?: string | undefined;
		state?: "never" | "pending" | "pushed" | "drifted" | undefined;
	} | undefined;
}>;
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
	status: z.ZodDefault<z.ZodEnum<[
		"active",
		"on_hold",
		"complete",
		"archived"
	]>>;
	rank: z.ZodOptional<z.ZodNumber>;
	jiraProjectKey: z.ZodOptional<z.ZodString>;
	created: z.ZodString;
	updated: z.ZodString;
}, "strip", z.ZodTypeAny, {
	name: string;
	status: "active" | "on_hold" | "complete" | "archived";
	key: string;
	created: string;
	updated: string;
	category?: string | undefined;
	lead?: string | undefined;
	startDate?: string | undefined;
	dueDate?: string | undefined;
	rank?: number | undefined;
	jiraProjectKey?: string | undefined;
}, {
	name: string;
	key: string;
	created: string;
	updated: string;
	status?: "active" | "on_hold" | "complete" | "archived" | undefined;
	category?: string | undefined;
	lead?: string | undefined;
	startDate?: string | undefined;
	dueDate?: string | undefined;
	rank?: number | undefined;
	jiraProjectKey?: string | undefined;
}>;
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
	type: z.ZodDefault<z.ZodEnum<[
		"epic",
		"story",
		"task",
		"bug",
		"subtask"
	]>>;
	summary: z.ZodString;
	description: z.ZodDefault<z.ZodString>;
	status: z.ZodOptional<z.ZodEnum<[
		"todo",
		"in_progress",
		"in_review",
		"blocked",
		"done",
		"disregard"
	]>>;
	priority: z.ZodOptional<z.ZodEnum<[
		"highest",
		"high",
		"medium",
		"low",
		"lowest"
	]>>;
	parent: z.ZodOptional<z.ZodString>;
	category: z.ZodOptional<z.ZodString>;
	labels: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
	components: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
	assignee: z.ZodOptional<z.ZodString>;
	reporter: z.ZodOptional<z.ZodString>;
	startDate: z.ZodOptional<z.ZodString>;
	dueDate: z.ZodOptional<z.ZodString>;
	estimate: z.ZodOptional<z.ZodNumber>;
	cadence: z.ZodOptional<z.ZodEnum<[
		"daily",
		"weekly",
		"monthly",
		"quarterly",
		"none"
	]>>;
	dependsOn: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
	links: z.ZodOptional<z.ZodArray<z.ZodObject<{
		type: z.ZodEnum<[
			"url",
			"file",
			"folder",
			"item",
			"outlook",
			"note"
		]>;
		target: z.ZodString;
		label: z.ZodOptional<z.ZodString>;
		addedAt: z.ZodOptional<z.ZodString>;
	}, "strict", z.ZodTypeAny, {
		type: "url" | "item" | "file" | "folder" | "outlook" | "note";
		target: string;
		label?: string | undefined;
		addedAt?: string | undefined;
	}, {
		type: "url" | "item" | "file" | "folder" | "outlook" | "note";
		target: string;
		label?: string | undefined;
		addedAt?: string | undefined;
	}>, "many">>;
}, "strict", z.ZodTypeAny, {
	summary: string;
	description: string;
	type: "epic" | "story" | "task" | "bug" | "subtask";
	project: string;
	status?: "done" | "disregard" | "todo" | "in_progress" | "in_review" | "blocked" | undefined;
	priority?: "highest" | "high" | "medium" | "low" | "lowest" | undefined;
	parent?: string | undefined;
	category?: string | undefined;
	assignee?: string | undefined;
	reporter?: string | undefined;
	cadence?: "daily" | "weekly" | "monthly" | "quarterly" | "none" | undefined;
	labels?: string[] | undefined;
	estimate?: number | undefined;
	components?: string[] | undefined;
	startDate?: string | undefined;
	dueDate?: string | undefined;
	dependsOn?: string[] | undefined;
	links?: {
		type: "url" | "item" | "file" | "folder" | "outlook" | "note";
		target: string;
		label?: string | undefined;
		addedAt?: string | undefined;
	}[] | undefined;
}, {
	summary: string;
	project: string;
	description?: string | undefined;
	type?: "epic" | "story" | "task" | "bug" | "subtask" | undefined;
	status?: "done" | "disregard" | "todo" | "in_progress" | "in_review" | "blocked" | undefined;
	priority?: "highest" | "high" | "medium" | "low" | "lowest" | undefined;
	parent?: string | undefined;
	category?: string | undefined;
	assignee?: string | undefined;
	reporter?: string | undefined;
	cadence?: "daily" | "weekly" | "monthly" | "quarterly" | "none" | undefined;
	labels?: string[] | undefined;
	estimate?: number | undefined;
	components?: string[] | undefined;
	startDate?: string | undefined;
	dueDate?: string | undefined;
	dependsOn?: string[] | undefined;
	links?: {
		type: "url" | "item" | "file" | "folder" | "outlook" | "note";
		target: string;
		label?: string | undefined;
		addedAt?: string | undefined;
	}[] | undefined;
}>;
type CreateItemInput = z.infer<typeof CreateItemInput>;
declare const ItemFilter: z.ZodObject<{
	project: z.ZodOptional<z.ZodString>;
	type: z.ZodOptional<z.ZodEnum<[
		"epic",
		"story",
		"task",
		"bug",
		"subtask"
	]>>;
	status: z.ZodOptional<z.ZodUnion<[
		z.ZodEnum<[
			"todo",
			"in_progress",
			"in_review",
			"blocked",
			"done",
			"disregard"
		]>,
		z.ZodArray<z.ZodEnum<[
			"todo",
			"in_progress",
			"in_review",
			"blocked",
			"done",
			"disregard"
		]>, "many">
	]>>;
	priority: z.ZodOptional<z.ZodEnum<[
		"highest",
		"high",
		"medium",
		"low",
		"lowest"
	]>>;
	cadence: z.ZodOptional<z.ZodEnum<[
		"daily",
		"weekly",
		"monthly",
		"quarterly",
		"none"
	]>>;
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
	linkTarget: z.ZodOptional<z.ZodEffects<z.ZodString, string, string>>;
	linkLabel: z.ZodOptional<z.ZodEffects<z.ZodString, string, string>>;
	linkMatch: z.ZodDefault<z.ZodEnum<[
		"substring",
		"exact"
	]>>;
	sort: z.ZodDefault<z.ZodEnum<[
		"work",
		"rank"
	]>>;
	limit: z.ZodDefault<z.ZodNumber>;
	offset: z.ZodDefault<z.ZodNumber>;
}, "strict", z.ZodTypeAny, {
	sort: "rank" | "work";
	limit: number;
	offset: number;
	linkMatch: "exact" | "substring";
	open?: boolean | undefined;
	ready?: boolean | undefined;
	type?: "epic" | "story" | "task" | "bug" | "subtask" | undefined;
	status?: "done" | "disregard" | "todo" | "in_progress" | "in_review" | "blocked" | ("done" | "disregard" | "todo" | "in_progress" | "in_review" | "blocked")[] | undefined;
	priority?: "highest" | "high" | "medium" | "low" | "lowest" | undefined;
	parent?: string | undefined;
	category?: string | undefined;
	assignee?: string | undefined;
	reporter?: string | undefined;
	cadence?: "daily" | "weekly" | "monthly" | "quarterly" | "none" | undefined;
	project?: string | undefined;
	label?: string | undefined;
	text?: string | undefined;
	dueBefore?: string | undefined;
	dueAfter?: string | undefined;
	startBefore?: string | undefined;
	startAfter?: string | undefined;
	linkTarget?: string | undefined;
	linkLabel?: string | undefined;
}, {
	open?: boolean | undefined;
	ready?: boolean | undefined;
	type?: "epic" | "story" | "task" | "bug" | "subtask" | undefined;
	status?: "done" | "disregard" | "todo" | "in_progress" | "in_review" | "blocked" | ("done" | "disregard" | "todo" | "in_progress" | "in_review" | "blocked")[] | undefined;
	priority?: "highest" | "high" | "medium" | "low" | "lowest" | undefined;
	parent?: string | undefined;
	category?: string | undefined;
	assignee?: string | undefined;
	reporter?: string | undefined;
	cadence?: "daily" | "weekly" | "monthly" | "quarterly" | "none" | undefined;
	project?: string | undefined;
	label?: string | undefined;
	text?: string | undefined;
	sort?: "rank" | "work" | undefined;
	limit?: number | undefined;
	offset?: number | undefined;
	dueBefore?: string | undefined;
	dueAfter?: string | undefined;
	startBefore?: string | undefined;
	startAfter?: string | undefined;
	linkTarget?: string | undefined;
	linkLabel?: string | undefined;
	linkMatch?: "exact" | "substring" | undefined;
}>;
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
}
interface MoveProjectResult {
	/** Every key that changed, old to new. */
	rekeyed: Array<{
		from: string;
		to: string;
	}>;
	/** Set when the moved item's parent stayed behind and the link was dropped. */
	parentDropped?: string;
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
	/** One item, followed across key changes. Mutually exclusive with project. */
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
	private loaded;
	private lastCommitError?;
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
	 * Built into fresh maps and swapped in at the end, rather than clearing the
	 * live ones first. Clearing up front left the vault genuinely empty across
	 * every `await` in the read below, and a `load()` triggered by the file
	 * watcher runs interleaved with whatever else is in flight — so a multi-step
	 * write such as attaching four dropped files at once would hit a `getItem`
	 * that threw "No item with key ...", losing the rest of the batch. Swapping
	 * at the end means there is no window in which the index is wrong: it is the
	 * old contents, then the new ones.
	 */
	load(): Promise<{
		items: number;
		projects: number;
		errors: string[];
		notices: string[];
	}>;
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
	listItems(filterInput?: Partial<ItemFilter>): {
		total: number;
		items: Item[];
	};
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
	 * as last loaded (the MCP server reloads just before the call), so a caller
	 * adding one label never has to read the list first and cannot clobber a
	 * label another writer added since the caller's own read. This does not
	 * reload, so a write landing during the call is still last-write-wins.
	 * Passing them together with `labels` is refused: a replace and an
	 * edit of the same list in one call has no single obvious meaning.
	 */
	updateItem(key: string, rawPatch: unknown): Promise<Item>;
	/**
	 * Turns `addDependsOn`/`removeDependsOn` (see DependsOnEdits) into the
	 * edited `dependsOn` list, by the same rules as applyLabelEdits: resolved
	 * against the item as last loaded, a no-op add or remove is silent, and a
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
	 * This is a check against the vault as last loaded, not a lock. The MCP
	 * server reloads just before calling it, but two processes claiming the same
	 * item in the same instant can both pass the check, and the later write
	 * wins. Readiness (open blocked-by links) is not checked here either.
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
	 * higher rank.
	 */
	moveItem(key: string, position?: {
		after?: string;
		before?: string;
	}): Promise<Item>;
	/**
	 * Respace every rank in a project to multiples of RANK_GAP, preserving the
	 * current order. One commit for the lot rather than one per item.
	 */
	private renumber;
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
	 * A note removed between the read and the write comes back with the new
	 * text: a duplicate of what is in the trash, never a lost edit.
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
	 */
	renameProject(oldKey: string, newKey: string): Promise<Project>;
	/**
	 * Move an item, and everything beneath it, into another project.
	 *
	 * Jira calls this Move, and like Jira it issues fresh keys in the target: a
	 * key belongs to a project, so ACME-5 cannot stay ACME-5 once it lives in OPS.
	 * The subtree moves together, because an epic without its stories is rarely
	 * what anyone means.
	 */
	moveItemsToProject(key: string, targetProject: string, opts?: {
		parent?: string | null;
	}): Promise<MoveProjectResult>;
	/**
	 * Trash a project. Its items are trashed alongside it but as separate entries,
	 * so they can be restored one at a time.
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
	 */
	history(query?: HistoryQuery): Promise<HistoryPage>;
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
	private writeProject;
	/**
	 * Allocates the next key for a project. Takes the max of the stored counter
	 * and the highest key on disk so a deleted item never has its key reused —
	 * important once keys have been referenced in Jira or in an email.
	 */
	private readCounters;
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
declare const JiraMapSchema: z.ZodEffects<z.ZodObject<{
	jiraProjectKey: z.ZodString;
	baseUrl: z.ZodOptional<z.ZodString>;
	issueTypes: z.ZodObject<{
		epic: z.ZodDefault<z.ZodString>;
		story: z.ZodDefault<z.ZodString>;
		task: z.ZodDefault<z.ZodString>;
		bug: z.ZodDefault<z.ZodString>;
		subtask: z.ZodDefault<z.ZodString>;
	}, "strip", z.ZodTypeAny, {
		epic: string;
		story: string;
		task: string;
		bug: string;
		subtask: string;
	}, {
		epic?: string | undefined;
		story?: string | undefined;
		task?: string | undefined;
		bug?: string | undefined;
		subtask?: string | undefined;
	}>;
	priorities: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodString>>;
	/**
	 * Custom field IDs, discovered from your instance rather than guessed.
	 * Run `vault jira discover` against a live instance to fill these in —
	 * start date in particular is a different customfield_NNNNN on every site.
	 */
	fields: z.ZodDefault<z.ZodObject<{
		startDate: z.ZodOptional<z.ZodString>;
		estimate: z.ZodOptional<z.ZodString>;
		epicLink: z.ZodOptional<z.ZodString>;
		category: z.ZodDefault<z.ZodString>;
	}, "strip", z.ZodTypeAny, {
		category: string;
		estimate?: string | undefined;
		startDate?: string | undefined;
		epicLink?: string | undefined;
	}, {
		category?: string | undefined;
		estimate?: string | undefined;
		startDate?: string | undefined;
		epicLink?: string | undefined;
	}>>;
	/**
	 * `site` sends a classic API token to `baseUrl`; `scoped` sends a scoped
	 * token through Atlassian's gateway, which needs `cloudId`. See
	 * `jira-client.ts`. The credential itself is never in this file.
	 */
	auth: z.ZodDefault<z.ZodEnum<[
		"site",
		"scoped"
	]>>;
	cloudId: z.ZodOptional<z.ZodString>;
	/**
	 * Vault people, as the vault spells them, to Jira accounts. Jira Cloud
	 * takes `{ accountId }` for every user field and has not accepted a name
	 * since 2019, so an assignee with no entry here is pushed unassigned.
	 * Keys are matched case-insensitively, as `listItems` matches people.
	 */
	people: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodObject<{
		accountId: z.ZodString;
		displayName: z.ZodOptional<z.ZodString>;
	}, "strict", z.ZodTypeAny, {
		accountId: string;
		displayName?: string | undefined;
	}, {
		accountId: string;
		displayName?: string | undefined;
	}>>>;
	/**
	 * Jira fields with no vault equivalent, keyed by field id. `value` is stored
	 * already in the shape Jira's create API takes. `always` sends it on every
	 * issue; `ask` offers it, prefilled, in the push pane for that push only.
	 * `issueTypes` limits the field to the types whose create screen has it.
	 */
	extraFields: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodObject<{
		name: z.ZodOptional<z.ZodString>;
		mode: z.ZodDefault<z.ZodEnum<[
			"always",
			"ask"
		]>>;
		value: z.ZodUnknown;
		issueTypes: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
	}, "strict", z.ZodTypeAny, {
		mode: "always" | "ask";
		name?: string | undefined;
		value?: unknown;
		issueTypes?: string[] | undefined;
	}, {
		name?: string | undefined;
		value?: unknown;
		mode?: "always" | "ask" | undefined;
		issueTypes?: string[] | undefined;
	}>>>;
	/** The older form of `extraFields`: always sent, no names. Still read. */
	defaults: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
	/** Local statuses to Jira transition names, applied after creation. */
	statusTransitions: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodString>>;
}, "strict", z.ZodTypeAny, {
	jiraProjectKey: string;
	auth: "site" | "scoped";
	issueTypes: {
		epic: string;
		story: string;
		task: string;
		bug: string;
		subtask: string;
	};
	fields: {
		category: string;
		estimate?: string | undefined;
		startDate?: string | undefined;
		epicLink?: string | undefined;
	};
	priorities: Record<string, string>;
	people: Record<string, {
		accountId: string;
		displayName?: string | undefined;
	}>;
	extraFields: Record<string, {
		mode: "always" | "ask";
		name?: string | undefined;
		value?: unknown;
		issueTypes?: string[] | undefined;
	}>;
	defaults: Record<string, unknown>;
	statusTransitions: Record<string, string>;
	cloudId?: string | undefined;
	baseUrl?: string | undefined;
}, {
	jiraProjectKey: string;
	issueTypes: {
		epic?: string | undefined;
		story?: string | undefined;
		task?: string | undefined;
		bug?: string | undefined;
		subtask?: string | undefined;
	};
	auth?: "site" | "scoped" | undefined;
	cloudId?: string | undefined;
	fields?: {
		category?: string | undefined;
		estimate?: string | undefined;
		startDate?: string | undefined;
		epicLink?: string | undefined;
	} | undefined;
	baseUrl?: string | undefined;
	priorities?: Record<string, string> | undefined;
	people?: Record<string, {
		accountId: string;
		displayName?: string | undefined;
	}> | undefined;
	extraFields?: Record<string, {
		name?: string | undefined;
		value?: unknown;
		mode?: "always" | "ask" | undefined;
		issueTypes?: string[] | undefined;
	}> | undefined;
	defaults?: Record<string, unknown> | undefined;
	statusTransitions?: Record<string, string> | undefined;
}>, {
	jiraProjectKey: string;
	auth: "site" | "scoped";
	issueTypes: {
		epic: string;
		story: string;
		task: string;
		bug: string;
		subtask: string;
	};
	fields: {
		category: string;
		estimate?: string | undefined;
		startDate?: string | undefined;
		epicLink?: string | undefined;
	};
	priorities: Record<string, string>;
	people: Record<string, {
		accountId: string;
		displayName?: string | undefined;
	}>;
	extraFields: Record<string, {
		mode: "always" | "ask";
		name?: string | undefined;
		value?: unknown;
		issueTypes?: string[] | undefined;
	}>;
	defaults: Record<string, unknown>;
	statusTransitions: Record<string, string>;
	cloudId?: string | undefined;
	baseUrl?: string | undefined;
}, {
	jiraProjectKey: string;
	issueTypes: {
		epic?: string | undefined;
		story?: string | undefined;
		task?: string | undefined;
		bug?: string | undefined;
		subtask?: string | undefined;
	};
	auth?: "site" | "scoped" | undefined;
	cloudId?: string | undefined;
	fields?: {
		category?: string | undefined;
		estimate?: string | undefined;
		startDate?: string | undefined;
		epicLink?: string | undefined;
	} | undefined;
	baseUrl?: string | undefined;
	priorities?: Record<string, string> | undefined;
	people?: Record<string, {
		accountId: string;
		displayName?: string | undefined;
	}> | undefined;
	extraFields?: Record<string, {
		name?: string | undefined;
		value?: unknown;
		mode?: "always" | "ask" | undefined;
		issueTypes?: string[] | undefined;
	}> | undefined;
	defaults?: Record<string, unknown> | undefined;
	statusTransitions?: Record<string, string> | undefined;
}>;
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
 * Copied from the desktop's `src/shared/api.ts` (TV-49), which keeps its own
 * until it runs on this package (TV-50). They are plain data, so they cross
 * Electron's IPC and a VS Code webview's postMessage alike.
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
/**
 * Owns the single Vault instance, the file watcher, and snapshot production.
 *
 * Host-neutral: it needs Node, `chokidar` and `todo-vault`, and nothing from
 * Electron or VS Code. The desktop's main process and an editor's extension
 * host both run it, and their UIs only ever see the plain-object snapshots it
 * produces. A host calls `stopWatching()` when it shuts down, since the
 * watcher's handles keep the process busy and hold folders open on Windows.
 */
export declare class VaultService extends EventEmitter {
	private vault;
	private watcher;
	private debounce;
	private readonly log;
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
	open(root: string): Promise<VaultSnapshot>;
	init(root: string): Promise<VaultSnapshot>;
	private attach;
	/** Manual refresh. `snapshot()` re-reads from disk itself. */
	reload(): Promise<VaultSnapshot>;
	private requireVault;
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
	private emitSnapshot;
	stopWatching(): Promise<void>;
	/**
	 * The queued entry point. Callers outside this class use this one, so a
	 * snapshot can never be read out of the middle of a half-finished write.
	 */
	snapshot(): Promise<VaultSnapshot>;
	/** The body of `snapshot`, for callers that already hold the queue slot. */
	private readSnapshot;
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
	 * A page of commits. The one read here that deliberately skips `serialize`.
	 *
	 * `git log` reads the object database, which auto-commit only ever appends
	 * to, and touches neither the working tree nor the in-memory index — the two
	 * things the queue exists to protect. Queuing it would make History wait
	 * behind a batch of attachment writes for an answer none of them can change.
	 * `listTrash` is queued for the opposite reason: it reads the working tree,
	 * which a write is part-way through rewriting.
	 */
	getHistory(query: HistoryQuery): Promise<HistoryPage>;
	/**
	 * Reload before every write, then hand the vault to the caller.
	 *
	 * The MCP server does the same thing for the same reason: an external Claude
	 * may have changed a file since this process last read it, and writing back
	 * stale state would clobber it. Last-write-wins is the accepted trade, but
	 * only over state that was fresh a moment ago.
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
	addComment(key: string, body: string): Promise<Item>;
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

declare namespace z {
	export { AnyZodObject, AnyZodTuple, ArrayCardinality, ArrayKeys, AssertArray, AsyncParseReturnType, BRAND, CatchallInput, CatchallOutput, CustomErrorParams, DIRTY, DenormalizedError, EMPTY_PATH, Effect, EnumLike, EnumValues, ErrorMapCtx, FilterEnum, INVALID, Indices, InnerTypeOfFunction, InputTypeOfTuple, InputTypeOfTupleWithRest, IpVersion, IssueData, KeySchema, NEVER, OK, ObjectPair, OuterTypeOfFunction, OutputTypeOfTuple, OutputTypeOfTupleWithRest, ParseContext, ParseInput, ParseParams, ParsePath, ParsePathComponent, ParseResult, ParseReturnType, ParseStatus, PassthroughType, PreprocessEffect, Primitive, ProcessedCreateParams, RawCreateParams, RecordType, Refinement, RefinementCtx, RefinementEffect, SafeParseError, SafeParseReturnType, SafeParseSuccess, Scalars, SomeZodObject, StringValidation, SuperRefinement, SyncParseReturnType, TransformEffect, TypeOf, TypeOf as infer, UnknownKeysParam, Values, Writeable, ZodAny, ZodAnyDef, ZodArray, ZodArrayDef, ZodBigInt, ZodBigIntCheck, ZodBigIntDef, ZodBoolean, ZodBooleanDef, ZodBranded, ZodBrandedDef, ZodCatch, ZodCatchDef, ZodCustomIssue, ZodDate, ZodDateCheck, ZodDateDef, ZodDefault, ZodDefaultDef, ZodDiscriminatedUnion, ZodDiscriminatedUnionDef, ZodDiscriminatedUnionOption, ZodEffects, ZodEffects as ZodTransformer, ZodEffectsDef, ZodEnum, ZodEnumDef, ZodError, ZodErrorMap, ZodFirstPartySchemaTypes, ZodFirstPartyTypeKind, ZodFormattedError, ZodFunction, ZodFunctionDef, ZodIntersection, ZodIntersectionDef, ZodInvalidArgumentsIssue, ZodInvalidDateIssue, ZodInvalidEnumValueIssue, ZodInvalidIntersectionTypesIssue, ZodInvalidLiteralIssue, ZodInvalidReturnTypeIssue, ZodInvalidStringIssue, ZodInvalidTypeIssue, ZodInvalidUnionDiscriminatorIssue, ZodInvalidUnionIssue, ZodIssue, ZodIssueBase, ZodIssueCode, ZodIssueOptionalMessage, ZodLazy, ZodLazyDef, ZodLiteral, ZodLiteralDef, ZodMap, ZodMapDef, ZodNaN, ZodNaNDef, ZodNativeEnum, ZodNativeEnumDef, ZodNever, ZodNeverDef, ZodNonEmptyArray, ZodNotFiniteIssue, ZodNotMultipleOfIssue, ZodNull, ZodNullDef, ZodNullable, ZodNullableDef, ZodNullableType, ZodNumber, ZodNumberCheck, ZodNumberDef, ZodObject, ZodObjectDef, ZodOptional, ZodOptionalDef, ZodOptionalType, ZodParsedType, ZodPipeline, ZodPipelineDef, ZodPromise, ZodPromiseDef, ZodRawShape, ZodReadonly, ZodReadonlyDef, ZodRecord, ZodRecordDef, ZodSet, ZodSetDef, ZodString, ZodStringCheck, ZodStringDef, ZodSymbol, ZodSymbolDef, ZodTooBigIssue, ZodTooSmallIssue, ZodTuple, ZodTupleDef, ZodTupleItems, ZodType, ZodType as Schema, ZodType as ZodSchema, ZodTypeAny, ZodTypeDef, ZodUndefined, ZodUndefinedDef, ZodUnion, ZodUnionDef, ZodUnionOptions, ZodUnknown, ZodUnknownDef, ZodUnrecognizedKeysIssue, ZodVoid, ZodVoidDef, addIssueToContext, anyType as any, arrayOutputType, arrayType as array, baseObjectInputType, baseObjectOutputType, bigIntType as bigint, booleanType as boolean, coerce, custom, dateType as date, datetimeRegex, deoptional, discriminatedUnionType as discriminatedUnion, effectsType as effect, effectsType as transformer, enumType as enum, errorMap as defaultErrorMap, functionType as function, getErrorMap, getParsedType, inferFlattenedErrors, inferFormattedError, input, instanceOfType as instanceof, intersectionType as intersection, isAborted, isAsync, isDirty, isValid, late, lazyType as lazy, literalType as literal, makeIssue, mapType as map, mergeTypes, nanType as nan, nativeEnumType as nativeEnum, neverType as never, noUnrecognized, nullType as null, nullableType as nullable, numberType as number, objectInputType, objectOutputType, objectType as object, objectUtil, oboolean, onumber, optionalType as optional, ostring, output, pipelineType as pipeline, preprocessType as preprocess, promiseType as promise, quotelessJson, recordType as record, setErrorMap, setType as set, strictObjectType as strictObject, stringType as string, symbolType as symbol, tupleType as tuple, typeToFlattenedError, typecast, undefinedType as undefined, unionType as union, unknownType as unknown, util, voidType as void };
}

export {
	AgendaScope$1 as AgendaScope,
};

export {};

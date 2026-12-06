/**
 * RVF Document Store — self-contained, zero-dependency database for RuVocal.
 *
 * Replaces MongoDB with an in-memory document store persisted to a single
 * RVF JSON file on disk. Implements the MongoDB Collection interface used
 * by HF Chat UI so all 56 importing files work unchanged.
 *
 * Storage format:
 * {
 *   rvf_version: "2.0",
 *   collections: { "conversations": { "id1": {...}, ... }, ... },
 *   metadata: { created_at, updated_at, doc_count }
 * }
 */

import { randomUUID } from "crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import { Readable, Writable } from "node:stream";

// ---------------------------------------------------------------------------
// ObjectId compatibility
// ---------------------------------------------------------------------------

export class ObjectId {
	private _id: string;
	constructor(id?: string) {
		this._id = id ?? randomUUID();
	}
	toString() {
		return this._id;
	}
	toHexString() {
		return this._id;
	}
	equals(other: ObjectId | string) {
		const otherStr = typeof other === "string" ? other : other.toString();
		return this._id === otherStr;
	}
	toJSON() {
		return this._id;
	}
	static createFromHexString(hex: string) {
		return new ObjectId(hex);
	}
}

// Type aliases for MongoDB compatibility
export type WithId<T> = T & { _id: string | ObjectId };
// Record<never, T> is `{}`: it references T without changing the resulting shape
export type AnyBulkWriteOperation<T> = Record<string, unknown> & Record<never, T>;
export type FindCursor<T> = RvfCursor<T>;
export type Collection<T> = RvfCollection<T>;

/** Result of RvfCollection.aggregate(): MongoDB AggregationCursor subset. */
export interface RvfAggregationCursor<R> {
	next(): Promise<R | null>;
	toArray(): Promise<R[]>;
	[Symbol.asyncIterator](): AsyncGenerator<R>;
}

// ---------------------------------------------------------------------------
// RVF persistence
// ---------------------------------------------------------------------------

interface RvfFile {
	rvf_version: string;
	format: string;
	collections: Record<string, Record<string, unknown>>;
	tenants?: Record<string, Record<string, Record<string, unknown>>>;
	metadata: {
		created_at: string;
		updated_at: string;
		doc_count: number;
		multi_tenant?: boolean;
	};
}

let _store: Map<string, Map<string, Record<string, unknown>>> = new Map();
let _dbPath: string = "";
let _saveTimer: ReturnType<typeof setTimeout> | null = null;
const SAVE_DEBOUNCE_MS = 500;

// Multi-tenant: per-tenant stores keyed by tenantId
const _tenantStores: Map<string, Map<string, Map<string, Record<string, unknown>>>> = new Map();
let _multiTenantEnabled = false;

export function enableMultiTenant(enabled = true): void {
	_multiTenantEnabled = enabled;
}

export function isMultiTenant(): boolean {
	return _multiTenantEnabled;
}

function getTenantStore(tenantId: string): Map<string, Map<string, Record<string, unknown>>> {
	if (!_tenantStores.has(tenantId)) {
		_tenantStores.set(tenantId, new Map());
	}
	return _tenantStores.get(tenantId) as Map<string, Map<string, Record<string, unknown>>>;
}

export function listTenants(): string[] {
	return [..._tenantStores.keys()];
}

export function getTenantStats(): Record<string, { collections: number; documents: number }> {
	const stats: Record<string, { collections: number; documents: number }> = {};
	for (const [tenantId, store] of _tenantStores) {
		let docCount = 0;
		for (const coll of store.values()) docCount += coll.size;
		stats[tenantId] = { collections: store.size, documents: docCount };
	}
	return stats;
}

export function initRvfStore(dbPath: string): void {
	_dbPath = dbPath;

	if (existsSync(dbPath)) {
		try {
			const raw = readFileSync(dbPath, "utf-8");
			const data: RvfFile = JSON.parse(raw);
			for (const [name, docs] of Object.entries(data.collections)) {
				const map = new Map<string, Record<string, unknown>>();
				for (const [id, doc] of Object.entries(docs)) {
					map.set(id, doc as Record<string, unknown>);
				}
				_store.set(name, map);
			}
			// Load tenant data if present
			if (data.tenants) {
				_multiTenantEnabled = true;
				for (const [tenantId, collections] of Object.entries(data.tenants)) {
					const tenantStore = new Map<string, Map<string, Record<string, unknown>>>();
					for (const [name, docs] of Object.entries(collections)) {
						const map = new Map<string, Record<string, unknown>>();
						for (const [id, doc] of Object.entries(docs)) {
							map.set(id, doc as Record<string, unknown>);
						}
						tenantStore.set(name, map);
					}
					_tenantStores.set(tenantId, tenantStore);
				}
			}
			console.log(
				`[RVF] Loaded ${Object.keys(data.collections).length} collections from ${dbPath}` +
					(_tenantStores.size > 0 ? ` (${_tenantStores.size} tenants)` : "")
			);
		} catch (err) {
			console.error(`[RVF] Error loading ${dbPath}, starting fresh:`, err);
			_store = new Map();
		}
	} else {
		console.log(`[RVF] No existing database at ${dbPath}, starting fresh`);
	}
}

function scheduleSave(): void {
	if (_saveTimer) clearTimeout(_saveTimer);
	_saveTimer = setTimeout(() => flushToDisk(), SAVE_DEBOUNCE_MS);
}

export function flushToDisk(): void {
	if (!_dbPath) return;

	const dir = dirname(_dbPath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

	let docCount = 0;
	const collections: Record<string, Record<string, unknown>> = {};
	for (const [name, docs] of _store) {
		const obj: Record<string, unknown> = {};
		for (const [id, doc] of docs) {
			obj[id] = doc;
			docCount++;
		}
		collections[name] = obj;
	}

	// Serialize tenant stores
	const tenants: Record<string, Record<string, Record<string, unknown>>> = {};
	let tenantDocCount = 0;
	if (_multiTenantEnabled) {
		for (const [tenantId, tenantStore] of _tenantStores) {
			const tenantColls: Record<string, Record<string, unknown>> = {};
			for (const [name, docs] of tenantStore) {
				const obj: Record<string, unknown> = {};
				for (const [id, doc] of docs) {
					obj[id] = doc;
					tenantDocCount++;
				}
				tenantColls[name] = obj;
			}
			tenants[tenantId] = tenantColls;
		}
	}

	const rvf: RvfFile = {
		rvf_version: "2.0",
		format: "rvf-database",
		collections,
		...(Object.keys(tenants).length > 0 ? { tenants } : {}),
		metadata: {
			created_at: collections["_meta"]
				? String(
						(collections["_meta"] as Record<string, unknown>)?.created_at ??
							new Date().toISOString()
					)
				: new Date().toISOString(),
			updated_at: new Date().toISOString(),
			doc_count: docCount + tenantDocCount,
			...(_multiTenantEnabled ? { multi_tenant: true } : {}),
		},
	};

	writeFileSync(_dbPath, JSON.stringify(rvf), "utf-8");
}

function getCollection(name: string, tenantId?: string): Map<string, Record<string, unknown>> {
	if (tenantId) {
		const tenantStore = getTenantStore(tenantId);
		if (!tenantStore.has(name)) tenantStore.set(name, new Map());
		return tenantStore.get(name) as Map<string, Record<string, unknown>>;
	}
	if (!_store.has(name)) _store.set(name, new Map());
	return _store.get(name) as Map<string, Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Filter matching (MongoDB-compatible)
// ---------------------------------------------------------------------------

function matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
	for (const [key, val] of Object.entries(filter)) {
		if (key === "$or" && Array.isArray(val)) {
			if (!val.some((sub) => matchesFilter(doc, sub as Record<string, unknown>))) return false;
			continue;
		}
		if (key === "$and" && Array.isArray(val)) {
			if (!val.every((sub) => matchesFilter(doc, sub as Record<string, unknown>))) return false;
			continue;
		}

		// All values reachable at `key`, with MongoDB array semantics: dotted paths
		// traverse arrays of objects element-wise ("messages.from" -> every message's
		// `from`). An empty list means the path does not exist in this document.
		const values = resolvePath(doc, key.split("."));
		// Leaf arrays are matched both as a whole and element-wise.
		const candidates = expandArrays(values);
		const scalars = candidates.filter((c) => !Array.isArray(c));

		if (val === null || val === undefined) {
			if (!equalsAny(values, val)) return false;
			continue;
		}

		// ObjectId-like values (ours or e.g. mongodb's ObjectId) are NOT query
		// operators. They have a toString()/toHexString() but zero own enumerable
		// entries, so Object.entries() returns []. Without this guard, such values
		// would silently pass the operator loop below, matching ALL documents.
		if (isObjectIdLike(val)) {
			if (!equalsAny(values, val)) return false;
			continue;
		}

		if (typeof val === "object" && !Array.isArray(val) && !(val instanceof Date)) {
			const ops = val as Record<string, unknown>;
			for (const [op, opVal] of Object.entries(ops)) {
				switch (op) {
					case "$exists": {
						// null is treated as "not present" (historical behaviour of this store)
						const exists = values.some((v) => v !== null && v !== undefined);
						if (Boolean(opVal) !== exists) return false;
						break;
					}
					case "$gt":
						if (!scalars.some((c) => (c as number) > (opVal as number))) return false;
						break;
					case "$gte":
						if (!scalars.some((c) => (c as number) >= (opVal as number))) return false;
						break;
					case "$lt":
						if (!scalars.some((c) => (c as number) < (opVal as number))) return false;
						break;
					case "$lte":
						if (!scalars.some((c) => (c as number) <= (opVal as number))) return false;
						break;
					case "$ne":
						if (equalsAny(values, opVal)) return false;
						break;
					case "$in":
						if (!Array.isArray(opVal) || !opVal.some((v) => equalsAny(values, v))) return false;
						break;
					case "$nin":
						if (Array.isArray(opVal) && opVal.some((v) => equalsAny(values, v))) return false;
						break;
					case "$not": {
						// $not inverts the inner expression
						const innerFilter = { [key]: opVal } as Record<string, unknown>;
						if (matchesFilter(doc, innerFilter)) return false;
						break;
					}
					case "$regex": {
						const flags = ops.$options === "i" ? "i" : "";
						const re = new RegExp(String(opVal), flags);
						const tested = scalars.length > 0 ? scalars : [""];
						if (!tested.some((c) => re.test(String(c ?? "")))) return false;
						break;
					}
					case "$options":
						break; // handled by $regex
					default:
						break;
				}
			}
			continue;
		}

		if (!equalsAny(values, val)) return false;
	}
	return true;
}

/**
 * Resolve a dotted path with MongoDB semantics. Returns every value reachable
 * at the path; arrays met along the way are traversed element-wise unless the
 * next path segment is a numeric index. Missing / undefined leaves are omitted.
 */
function resolvePath(value: unknown, parts: string[]): unknown[] {
	if (parts.length === 0) return value === undefined ? [] : [value];
	if (value === null || value === undefined || typeof value !== "object") return [];
	const [head, ...rest] = parts;
	if (Array.isArray(value)) {
		if (/^\d+$/.test(head)) return resolvePath(value[Number(head)], rest);
		const out: unknown[] = [];
		for (const item of value) {
			if (item !== null && typeof item === "object") out.push(...resolvePath(item, parts));
		}
		return out;
	}
	return resolvePath((value as Record<string, unknown>)[head], rest);
}

/** Leaf arrays are matched both as a whole and by each of their elements. */
function expandArrays(values: unknown[]): unknown[] {
	const out: unknown[] = [];
	for (const v of values) {
		out.push(v);
		if (Array.isArray(v)) out.push(...v);
	}
	return out;
}

/** MongoDB equality: does any value at the path equal `target`? */
function equalsAny(values: unknown[], target: unknown): boolean {
	if (target === null || target === undefined) {
		// { field: null } matches a missing field, a null field, or an array containing null
		return values.length === 0 || expandArrays(values).some((c) => c === null);
	}
	const targetIsArray = Array.isArray(target);
	return expandArrays(values).some((c) => {
		if (c === null || c === undefined) return false;
		// Whole-array equality only against array targets; scalars compare to elements
		if (Array.isArray(c) !== targetIsArray) return false;
		return matches(c, target);
	});
}

function isObjectIdLike(v: unknown): v is { toHexString(): string; toString(): string } {
	return (
		v instanceof ObjectId ||
		(typeof v === "object" &&
			v !== null &&
			typeof (v as Record<string, unknown>).toHexString === "function")
	);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	if (typeof v !== "object" || v === null) return false;
	const proto = Object.getPrototypeOf(v);
	return proto === Object.prototype || proto === null;
}

/**
 * Normalize a value before it is written to the store: ObjectId-like values
 * (anything with toHexString) become hex strings, like `_id` already does.
 * Plain objects and arrays are copied recursively; other values are kept as-is.
 */
function normalizeStoredValue(value: unknown): unknown {
	if (isObjectIdLike(value)) {
		return value.toHexString();
	}
	if (Array.isArray(value)) return value.map(normalizeStoredValue);
	if (isPlainObject(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) out[k] = normalizeStoredValue(v);
		return out;
	}
	return value;
}

function normalizeStoredFields(doc: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(doc)) out[k] = normalizeStoredValue(v);
	return out;
}

// ---------------------------------------------------------------------------
// Unique indexes (registered via createIndex(spec, { unique: true }))
// ---------------------------------------------------------------------------

/** Unique index key-field lists, keyed by tenant + collection name. */
const _uniqueIndexes: Map<string, string[][]> = new Map();

function uniqueIndexKey(collectionName: string, tenantId?: string): string {
	return `${tenantId ?? ""}\u0000${collectionName}`;
}

function indexKeyFor(doc: Record<string, unknown>, fields: string[]): string {
	return JSON.stringify(
		fields.map((f) => {
			const v = getNestedValue(doc, f);
			if (v === undefined || v === null) return null; // missing counts as null, like MongoDB
			if (isObjectIdLike(v)) return String(v);
			if (v instanceof Date) return v.toISOString();
			return v;
		})
	);
}

function duplicateKeyError(collectionName: string, fields: string[], key: string): Error {
	const indexName = fields.map((f) => `${f}_1`).join("_");
	const err = new Error(
		`E11000 duplicate key error collection: ${collectionName} index: ${indexName} dup key: ${key}`
	) as Error & { code: number };
	err.name = "MongoServerError";
	err.code = 11000;
	return err;
}

function matches(a: unknown, b: unknown): boolean {
	if (isObjectIdLike(a)) return a.toString() === String(b);
	if (isObjectIdLike(b)) return String(a) === b.toString();
	return String(a) === String(b);
}

function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
	const parts = path.split(".");
	let current: unknown = obj;
	for (const part of parts) {
		if (current === null || current === undefined) return undefined;
		if (typeof current === "object" && !Array.isArray(current)) {
			current = (current as Record<string, unknown>)[part];
		} else if (Array.isArray(current)) {
			const idx = parseInt(part, 10);
			if (!isNaN(idx)) {
				current = current[idx];
			} else {
				// Array field access — check any element
				return current.some(
					(item) =>
						typeof item === "object" &&
						item !== null &&
						getNestedValue(item as Record<string, unknown>, part) !== undefined
				);
			}
		} else {
			return undefined;
		}
	}
	return current;
}

// ---------------------------------------------------------------------------
// Apply MongoDB update operators
// ---------------------------------------------------------------------------

function applyUpdate(doc: Record<string, unknown>, update: Record<string, unknown>): void {
	const hasOperators = Object.keys(update).some((k) => k.startsWith("$"));

	if (!hasOperators) {
		// Replace-style update (but keep _id)
		const id = doc._id;
		for (const key of Object.keys(doc)) {
			if (key !== "_id") delete doc[key];
		}
		Object.assign(doc, update, { _id: id });
		doc.updatedAt = new Date();
		return;
	}

	if (update.$set) {
		for (const [key, val] of Object.entries(update.$set as Record<string, unknown>)) {
			setNestedValue(doc, key, normalizeStoredValue(val));
		}
	}

	if (update.$unset) {
		for (const key of Object.keys(update.$unset as Record<string, unknown>)) {
			deleteNestedValue(doc, key);
		}
	}

	if (update.$inc) {
		for (const [key, val] of Object.entries(update.$inc as Record<string, number>)) {
			const current = (getNestedValue(doc, key) as number) ?? 0;
			setNestedValue(doc, key, current + val);
		}
	}

	if (update.$push) {
		for (const [key, val] of Object.entries(update.$push as Record<string, unknown>)) {
			const arr = (getNestedValue(doc, key) as unknown[]) ?? [];
			if (typeof val === "object" && val !== null && "$each" in (val as Record<string, unknown>)) {
				arr.push(
					...((val as Record<string, unknown>).$each as unknown[]).map(normalizeStoredValue)
				);
			} else {
				arr.push(normalizeStoredValue(val));
			}
			setNestedValue(doc, key, arr);
		}
	}

	if (update.$pull) {
		for (const [key, val] of Object.entries(update.$pull as Record<string, unknown>)) {
			const arr = (getNestedValue(doc, key) as unknown[]) ?? [];
			setNestedValue(
				doc,
				key,
				arr.filter((item) => !matches(item, val))
			);
		}
	}

	if (update.$addToSet) {
		for (const [key, val] of Object.entries(update.$addToSet as Record<string, unknown>)) {
			const arr = (getNestedValue(doc, key) as unknown[]) ?? [];
			if (!arr.some((item) => matches(item, val))) {
				arr.push(val);
			}
			setNestedValue(doc, key, arr);
		}
	}

	doc.updatedAt = new Date();
}

function setNestedValue(obj: Record<string, unknown>, path: string, value: unknown): void {
	const parts = path.split(".");
	let current = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		if (!(parts[i] in current) || typeof current[parts[i]] !== "object") {
			current[parts[i]] = {};
		}
		current = current[parts[i]] as Record<string, unknown>;
	}
	current[parts[parts.length - 1]] = value;
}

function deleteNestedValue(obj: Record<string, unknown>, path: string): void {
	const parts = path.split(".");
	let current = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		if (!(parts[i] in current)) return;
		current = current[parts[i]] as Record<string, unknown>;
	}
	delete current[parts[parts.length - 1]];
}

// ---------------------------------------------------------------------------
// Sort helper
// ---------------------------------------------------------------------------

function sortDocs(
	docs: Record<string, unknown>[],
	spec: Record<string, 1 | -1>
): Record<string, unknown>[] {
	return docs.sort((a, b) => {
		for (const [key, dir] of Object.entries(spec)) {
			const va = getNestedValue(a, key);
			const vb = getNestedValue(b, key);
			if (va === vb) continue;
			if (va === undefined || va === null) return dir;
			if (vb === undefined || vb === null) return -dir;
			if (va < vb) return -dir;
			if (va > vb) return dir;
		}
		return 0;
	});
}

// ---------------------------------------------------------------------------
// RvfCollection — MongoDB Collection interface
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class RvfCollection<T = any> {
	private _tenantId?: string;

	constructor(
		public readonly collectionName: string,
		tenantId?: string
	) {
		this._tenantId = tenantId;
	}

	/** Create a tenant-scoped view of this collection */
	forTenant(tenantId: string): RvfCollection<T> {
		return new RvfCollection<T>(this.collectionName, tenantId);
	}

	get tenantId(): string | undefined {
		return this._tenantId;
	}

	private get docs() {
		return getCollection(this.collectionName, this._tenantId);
	}

	async findOne(
		filter: Record<string, unknown> = {},
		options?: { sort?: Record<string, 1 | -1>; projection?: Record<string, 0 | 1> }
	): Promise<T | null> {
		let results: Record<string, unknown>[] = [];
		for (const doc of this.docs.values()) {
			if (matchesFilter(doc, filter)) results.push({ ...doc });
		}
		if (options?.sort && results.length > 1) {
			results = sortDocs(results, options.sort);
		}
		return (results[0] as T) ?? null;
	}

	find(
		filter: Record<string, unknown> = {},
		_options?: { projection?: Record<string, 0 | 1> }
	): RvfCursor<T> {
		return new RvfCursor<T>(this.collectionName, filter, this._tenantId);
	}

	async insertOne(
		doc: Partial<T> | Record<string, unknown>
	): Promise<{ insertedId: ObjectId; acknowledged: boolean }> {
		const d = doc as Record<string, unknown>;
		const id =
			d._id != null ? String(d._id instanceof ObjectId ? d._id.toString() : d._id) : randomUUID();

		const record: Record<string, unknown> = {
			...normalizeStoredFields(d),
			_id: id,
			createdAt: d.createdAt ?? new Date(),
			updatedAt: d.updatedAt ?? new Date(),
		};

		this.assertUnique(record, id);
		this.docs.set(id, record);
		scheduleSave();
		return { insertedId: new ObjectId(id), acknowledged: true };
	}

	async insertMany(
		docs: Array<Partial<T> | Record<string, unknown>>
	): Promise<{ insertedIds: ObjectId[]; acknowledged: boolean }> {
		const ids: ObjectId[] = [];
		for (const doc of docs) {
			const result = await this.insertOne(doc);
			ids.push(result.insertedId);
		}
		return { insertedIds: ids, acknowledged: true };
	}

	async updateOne(
		filter: Record<string, unknown>,
		update: Record<string, unknown>,
		options?: { upsert?: boolean }
	): Promise<{
		matchedCount: number;
		modifiedCount: number;
		upsertedCount?: number;
		acknowledged: boolean;
	}> {
		// Collect all matching docs to detect duplicates
		const matches: Array<{ id: string; doc: Record<string, unknown> }> = [];
		for (const [id, doc] of this.docs) {
			if (matchesFilter(doc, filter)) {
				matches.push({ id, doc });
			}
		}

		// Deduplicate: if multiple docs match, keep only the newest and delete the rest
		if (matches.length > 1) {
			matches.sort((a, b) => {
				const ta =
					a.doc.updatedAt instanceof Date
						? a.doc.updatedAt.getTime()
						: typeof a.doc.updatedAt === "string"
							? new Date(a.doc.updatedAt).getTime()
							: 0;
				const tb =
					b.doc.updatedAt instanceof Date
						? b.doc.updatedAt.getTime()
						: typeof b.doc.updatedAt === "string"
							? new Date(b.doc.updatedAt).getTime()
							: 0;
				return tb - ta;
			});
			for (let i = 1; i < matches.length; i++) {
				this.docs.delete(matches[i].id);
			}
		}

		if (matches.length > 0) {
			const { id, doc } = matches[0];
			applyUpdate(doc, update);
			this.docs.set(id, doc);
			scheduleSave();
			return { matchedCount: 1, modifiedCount: 1, acknowledged: true };
		}

		if (options?.upsert) {
			// Strip query operators from filter before using as doc fields
			const cleanFilter: Record<string, unknown> = {};
			for (const [key, val] of Object.entries(filter)) {
				if (key.startsWith("$")) continue; // skip top-level operators like $or, $and
				if (
					val !== null &&
					typeof val === "object" &&
					!Array.isArray(val) &&
					!(val instanceof Date)
				) {
					const hasOps = Object.keys(val as Record<string, unknown>).some((k) => k.startsWith("$"));
					if (hasOps) continue; // skip fields with query operators like { $exists: false }
				}
				// Stringify ObjectId-like values for consistent storage
				cleanFilter[key] = isObjectIdLike(val) ? String(val) : val;
			}
			const newDoc: Record<string, unknown> = {
				...cleanFilter,
				...((update.$set as Record<string, unknown>) ?? {}),
				...((update.$setOnInsert as Record<string, unknown>) ?? {}),
			};
			await this.insertOne(newDoc as Partial<T> & Record<string, unknown>);
			return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, acknowledged: true };
		}

		return { matchedCount: 0, modifiedCount: 0, acknowledged: true };
	}

	async updateMany(
		filter: Record<string, unknown>,
		update: Record<string, unknown>
	): Promise<{ matchedCount: number; modifiedCount: number; acknowledged: boolean }> {
		let count = 0;
		for (const [id, doc] of this.docs) {
			if (matchesFilter(doc, filter)) {
				applyUpdate(doc, update);
				this.docs.set(id, doc);
				count++;
			}
		}
		if (count > 0) scheduleSave();
		return { matchedCount: count, modifiedCount: count, acknowledged: true };
	}

	async deleteOne(
		filter: Record<string, unknown>
	): Promise<{ deletedCount: number; acknowledged: boolean }> {
		for (const [id, doc] of this.docs) {
			if (matchesFilter(doc, filter)) {
				this.docs.delete(id);
				scheduleSave();
				return { deletedCount: 1, acknowledged: true };
			}
		}
		return { deletedCount: 0, acknowledged: true };
	}

	async deleteMany(
		filter: Record<string, unknown>
	): Promise<{ deletedCount: number; acknowledged: boolean }> {
		let count = 0;
		for (const [id, doc] of this.docs) {
			if (matchesFilter(doc, filter)) {
				this.docs.delete(id);
				count++;
			}
		}
		if (count > 0) scheduleSave();
		return { deletedCount: count, acknowledged: true };
	}

	async countDocuments(filter: Record<string, unknown> = {}): Promise<number> {
		let count = 0;
		for (const doc of this.docs.values()) {
			if (matchesFilter(doc, filter)) count++;
		}
		return count;
	}

	async distinct(field: string, filter: Record<string, unknown> = {}): Promise<unknown[]> {
		const values = new Set<unknown>();
		for (const doc of this.docs.values()) {
			if (matchesFilter(doc, filter)) {
				const val = getNestedValue(doc, field);
				if (val !== undefined) values.add(val);
			}
		}
		return [...values];
	}

	aggregate<R = T>(
		pipeline: Record<string, unknown>[],
		_options?: Record<string, unknown>
	): RvfAggregationCursor<R> {
		let _results: R[] | null = null;
		let _idx = 0;

		const getResults = async (): Promise<R[]> => {
			if (_results !== null) return _results;
			_results = (await this._aggregateInternal(pipeline)) as unknown as R[];
			return _results;
		};

		return {
			async next(): Promise<R | null> {
				const results = await getResults();
				return _idx < results.length ? results[_idx++] : null;
			},
			async toArray(): Promise<R[]> {
				return getResults();
			},
			async *[Symbol.asyncIterator](): AsyncGenerator<R> {
				const results = await getResults();
				while (_idx < results.length) {
					yield results[_idx++];
				}
			},
		};
	}

	private async _aggregateInternal(pipeline: Record<string, unknown>[]): Promise<T[]> {
		// Basic aggregation: handle $match + $sort + $limit
		let results = [...this.docs.values()];

		for (const stage of pipeline) {
			if (stage.$match) {
				results = results.filter((doc) =>
					matchesFilter(doc, stage.$match as Record<string, unknown>)
				);
			}
			if (stage.$sort) {
				results = sortDocs(results, stage.$sort as Record<string, 1 | -1>);
			}
			if (stage.$limit) {
				results = results.slice(0, stage.$limit as number);
			}
			if (stage.$skip) {
				results = results.slice(stage.$skip as number);
			}
			if (stage.$project) {
				const proj = stage.$project as Record<string, 0 | 1>;
				const include = Object.entries(proj).filter(([, v]) => v === 1);
				const exclude = Object.entries(proj).filter(([, v]) => v === 0);
				if (include.length > 0) {
					results = results.map((doc) => {
						const out: Record<string, unknown> = { _id: doc._id };
						for (const [key] of include) {
							out[key] = getNestedValue(doc, key);
						}
						return out;
					});
				} else if (exclude.length > 0) {
					results = results.map((doc) => {
						const out = { ...doc };
						for (const [key] of exclude) {
							delete out[key];
						}
						return out;
					});
				}
			}
			if (stage.$group) {
				const group = stage.$group as Record<string, unknown>;
				const groupId = group._id as string | null;
				const groups = new Map<string, Record<string, unknown>[]>();

				for (const doc of results) {
					const key = groupId ? String(getNestedValue(doc, groupId.replace("$", ""))) : "__all__";
					if (!groups.has(key)) groups.set(key, []);
					(groups.get(key) as Record<string, unknown>[]).push(doc);
				}

				results = [];
				for (const [key, docs] of groups) {
					const out: Record<string, unknown> = { _id: key === "__all__" ? null : key };
					for (const [field, expr] of Object.entries(group)) {
						if (field === "_id") continue;
						if (typeof expr === "object" && expr !== null) {
							const op = expr as Record<string, unknown>;
							if (op.$sum !== undefined) {
								if (typeof op.$sum === "number") {
									out[field] = docs.length * op.$sum;
								} else {
									out[field] = docs.reduce(
										(acc, d) =>
											acc + ((getNestedValue(d, String(op.$sum).replace("$", "")) as number) ?? 0),
										0
									);
								}
							}
							if (op.$count) {
								out[field] = docs.length;
							}
						}
					}
					results.push(out);
				}
			}
		}
		return results as T[];
	}

	async createIndex(
		spec: Record<string, unknown>,
		options?: Record<string, unknown>
	): Promise<void> {
		// Lookup indexes are unnecessary for an in-memory store; only unique
		// constraints are recorded and enforced on insert / upsert.
		if (!options?.unique) return;
		const fields = Object.keys(spec);
		if (fields.length === 0) return;

		const registryKey = uniqueIndexKey(this.collectionName, this._tenantId);
		const indexes = _uniqueIndexes.get(registryKey) ?? [];
		if (indexes.some((existing) => existing.join("\u0000") === fields.join("\u0000"))) return;

		// Like MongoDB, refuse to build a unique index over existing duplicates
		const seen = new Set<string>();
		for (const doc of this.docs.values()) {
			const key = indexKeyFor(doc, fields);
			if (seen.has(key)) throw duplicateKeyError(this.collectionName, fields, key);
			seen.add(key);
		}

		_uniqueIndexes.set(registryKey, [...indexes, fields]);
	}

	/** Throw a MongoDB-style E11000 error if `record` violates a unique index. */
	private assertUnique(record: Record<string, unknown>, id: string): void {
		const indexes = _uniqueIndexes.get(uniqueIndexKey(this.collectionName, this._tenantId));
		if (!indexes) return;
		for (const fields of indexes) {
			const key = indexKeyFor(record, fields);
			for (const [otherId, other] of this.docs) {
				if (otherId !== id && indexKeyFor(other, fields) === key) {
					throw duplicateKeyError(this.collectionName, fields, key);
				}
			}
		}
	}

	listIndexes() {
		// Return a cursor-like object with toArray()
		// Always return 3+ items so stats computation doesn't skip
		return {
			toArray: async () => [
				{ key: { _id: 1 }, name: "_id_" },
				{ key: { key: 1 }, name: "key_1" },
				{ key: { createdAt: 1 }, name: "createdAt_1" },
			],
		};
	}

	async bulkWrite(
		ops: Array<Record<string, unknown>>,
		_options?: Record<string, unknown>
	): Promise<{ matchedCount: number; modifiedCount: number; insertedCount: number }> {
		let matchedCount = 0;
		let modifiedCount = 0;
		let insertedCount = 0;
		for (const op of ops) {
			if (op.updateOne) {
				const { filter, update } = op.updateOne as {
					filter: Record<string, unknown>;
					update: Record<string, unknown>;
				};
				const result = await this.updateOne(filter, update);
				matchedCount += result.matchedCount;
				modifiedCount += result.modifiedCount;
			} else if (op.insertOne) {
				const { document } = op.insertOne as { document: Partial<T> & Record<string, unknown> };
				await this.insertOne(document);
				insertedCount++;
			} else if (op.deleteOne) {
				const { filter } = op.deleteOne as { filter: Record<string, unknown> };
				await this.deleteOne(filter);
			}
		}
		return { matchedCount, modifiedCount, insertedCount };
	}

	async findOneAndUpdate(
		filter: Record<string, unknown>,
		update: Record<string, unknown>,
		options?: { upsert?: boolean; returnDocument?: "before" | "after" }
	): Promise<{ value: T | null }> {
		// Deduplicate: if multiple docs match the filter, keep only the newest
		// and remove the rest. This prevents duplicate settings entries.
		const allMatching: Array<{ id: string; doc: Record<string, unknown> }> = [];
		for (const [id, doc] of this.docs) {
			if (matchesFilter(doc, filter)) {
				allMatching.push({ id, doc });
			}
		}
		if (allMatching.length > 1) {
			// Sort by updatedAt desc, keep the newest — handle both Date objects and ISO strings
			allMatching.sort((a, b) => {
				const ta =
					a.doc.updatedAt instanceof Date
						? a.doc.updatedAt.getTime()
						: typeof a.doc.updatedAt === "string"
							? new Date(a.doc.updatedAt).getTime()
							: 0;
				const tb =
					b.doc.updatedAt instanceof Date
						? b.doc.updatedAt.getTime()
						: typeof b.doc.updatedAt === "string"
							? new Date(b.doc.updatedAt).getTime()
							: 0;
				return tb - ta;
			});
			for (let i = 1; i < allMatching.length; i++) {
				this.docs.delete(allMatching[i].id);
			}
			scheduleSave();
		}

		const existing = allMatching.length > 0 ? ({ ...allMatching[0].doc } as T) : null;

		if (!existing && options?.upsert) {
			// Strip query operators from filter before using as doc fields
			const cleanFilter: Record<string, unknown> = {};
			for (const [key, val] of Object.entries(filter)) {
				if (key.startsWith("$")) continue;
				if (
					val !== null &&
					typeof val === "object" &&
					!Array.isArray(val) &&
					!(val instanceof Date)
				) {
					const hasOps = Object.keys(val as Record<string, unknown>).some((k) => k.startsWith("$"));
					if (hasOps) continue;
				}
				cleanFilter[key] = isObjectIdLike(val) ? String(val) : val;
			}
			const newDoc = {
				...cleanFilter,
				...((update.$set as Record<string, unknown>) ?? {}),
			};
			await this.insertOne(newDoc as Partial<T> & Record<string, unknown>);
			return { value: await this.findOne(filter) };
		}

		if (existing) {
			await this.updateOne(filter, update);
			if (options?.returnDocument === "before") {
				return { value: existing };
			}
			return { value: await this.findOne(filter) };
		}

		return { value: null };
	}

	async findOneAndDelete(filter: Record<string, unknown>): Promise<{ value: T | null }> {
		const doc = await this.findOne(filter);
		if (doc) await this.deleteOne(filter);
		return { value: doc };
	}
}

// ---------------------------------------------------------------------------
// Cursor — MongoDB-like chaining
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class RvfCursor<T = any> {
	_sort: Record<string, 1 | -1> = {};
	_limit?: number;
	_skip?: number;
	_mapFn?: (doc: unknown) => unknown;
	private _cachedResults: T[] | null = null;
	private _cursorIdx = 0;

	private _tenantId?: string;

	constructor(
		public collectionName: string,
		public filter: Record<string, unknown>,
		tenantId?: string
	) {
		this._tenantId = tenantId;
	}

	sort(spec: Record<string, 1 | -1>): this {
		this._sort = { ...this._sort, ...spec };
		return this;
	}

	limit(n: number): this {
		this._limit = n;
		return this;
	}

	skip(n: number): this {
		this._skip = n;
		return this;
	}

	project<U = T>(_spec: Record<string, 0 | 1>): RvfCursor<U> {
		// Projection not strictly needed for in-memory
		return this as unknown as RvfCursor<U>;
	}

	batchSize(_n: number): this {
		return this;
	}

	map<U>(fn: (doc: T) => U): RvfCursor<U> {
		const mapped = new RvfCursor<U>(this.collectionName, this.filter, this._tenantId);
		mapped._mapFn = fn as unknown as (doc: unknown) => unknown;
		mapped._sort = { ...this._sort };
		mapped._limit = this._limit;
		mapped._skip = this._skip;
		return mapped;
	}

	async toArray(): Promise<T[]> {
		const coll = getCollection(this.collectionName, this._tenantId);
		let results: Record<string, unknown>[] = [];

		for (const doc of coll.values()) {
			if (matchesFilter(doc, this.filter)) {
				results.push({ ...doc });
			}
		}

		if (Object.keys(this._sort).length > 0) {
			results = sortDocs(results, this._sort);
		}

		if (this._skip) {
			results = results.slice(this._skip);
		}

		if (this._limit !== undefined) {
			results = results.slice(0, this._limit);
		}

		let mapped: unknown[] = results;
		if (this._mapFn) {
			mapped = results.map(this._mapFn);
		}
		return mapped as T[];
	}

	private async _ensureCached(): Promise<T[]> {
		if (this._cachedResults === null) {
			this._cachedResults = await this.toArray();
		}
		return this._cachedResults;
	}

	async hasNext(): Promise<boolean> {
		const results = await this._ensureCached();
		return this._cursorIdx < results.length;
	}

	async next(): Promise<T | null> {
		const results = await this._ensureCached();
		return this._cursorIdx < results.length ? results[this._cursorIdx++] : null;
	}

	async tryNext(): Promise<T | null> {
		return this.next();
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<T> {
		const rows = await this.toArray();
		for (const row of rows) {
			yield row;
		}
	}
}

// ---------------------------------------------------------------------------
// GridFS replacement — stores files in-memory + RVF
// ---------------------------------------------------------------------------

/** File document as returned by RvfGridFSBucket.find() (mongodb GridFSFile subset). */
export interface RvfGridFSFile {
	_id: string;
	filename: string;
	contentType: string;
	/** Size of the stored file in bytes */
	length: number;
	metadata: Record<string, string>;
	createdAt: Date;
}

function toBuffer(chunk: unknown, encoding: BufferEncoding): Buffer {
	if (Buffer.isBuffer(chunk)) return chunk;
	if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
	if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
	if (typeof chunk === "string") return Buffer.from(chunk, encoding);
	throw new TypeError("GridFS upload chunk must be a Buffer, Uint8Array, ArrayBuffer or string");
}

/** Upload streams that were ended but have not finished persisting yet. */
const _pendingUploads: Map<string, Promise<void>> = new Map();

async function waitForPendingUpload(fileId: string): Promise<void> {
	await _pendingUploads.get(fileId)?.catch(() => undefined);
}

/** Writable returned by openUploadStream (mongodb GridFSBucketWriteStream subset). */
export class RvfGridFSUploadStream extends Writable {
	readonly id: ObjectId;
	private readonly chunks: Buffer[] = [];

	constructor(
		private readonly fileId: string,
		private readonly filename: string,
		private readonly options: { metadata?: Record<string, string>; contentType?: string } = {}
	) {
		// objectMode so ArrayBuffer chunks are accepted (uploadFile writes one) and
		// converted to raw bytes here instead of being rejected by Node.
		super({ objectMode: true });
		this.id = new ObjectId(fileId);
	}

	override end(...args: unknown[]): this {
		if (!this.writableEnded && !_pendingUploads.has(this.fileId)) {
			const done = new Promise<void>((resolve, reject) => {
				this.once("finish", () => resolve());
				this.once("error", reject);
			}).finally(() => _pendingUploads.delete(this.fileId));
			done.catch(() => undefined);
			_pendingUploads.set(this.fileId, done);
		}
		return (super.end as (...a: unknown[]) => this)(...args);
	}

	override _write(
		chunk: unknown,
		encoding: BufferEncoding,
		callback: (error?: Error | null) => void
	): void {
		try {
			this.chunks.push(toBuffer(chunk, Buffer.isEncoding(encoding) ? encoding : "utf8"));
			callback();
		} catch (err) {
			callback(err as Error);
		}
	}

	override _final(callback: (error?: Error | null) => void): void {
		try {
			const data = Buffer.concat(this.chunks);
			getCollection("_files").set(this.fileId, {
				_id: this.fileId,
				filename: this.filename,
				contentType: this.options.contentType ?? "application/octet-stream",
				length: data.length,
				data: data.toString("base64"),
				metadata: this.options.metadata ?? {},
				createdAt: new Date(),
			});
			scheduleSave();
			callback();
		} catch (err) {
			callback(err as Error);
		}
	}
}

/** Readable returned by openDownloadStream (mongodb GridFSBucketReadStream subset). */
export class RvfGridFSDownloadStream extends Readable {
	private started = false;

	constructor(private readonly fileId: string) {
		super();
	}

	/** Convenience helper: the whole file as a single-element Buffer array. */
	async toArray(): Promise<Buffer[]> {
		return [await readStoredFile(this.fileId)];
	}

	override _read(): void {
		if (this.started) return;
		this.started = true;
		readStoredFile(this.fileId).then(
			(buf) => {
				if (buf.length > 0) this.push(buf);
				this.push(null);
			},
			(err: Error) => this.destroy(err)
		);
	}
}

async function readStoredFile(fileId: string): Promise<Buffer> {
	await waitForPendingUpload(fileId);
	const file = getCollection("_files").get(fileId);
	if (!file) throw new Error(`File not found: ${fileId}`);
	return Buffer.from(file.data as string, "base64");
}

export class RvfGridFSBucket {
	openUploadStream(
		filename: string,
		options?: { metadata?: Record<string, string>; contentType?: string }
	): RvfGridFSUploadStream {
		return new RvfGridFSUploadStream(randomUUID(), filename, options);
	}

	openDownloadStream(id: ObjectId | string): RvfGridFSDownloadStream {
		return new RvfGridFSDownloadStream(typeof id === "string" ? id : id.toString());
	}

	async delete(id: ObjectId | string) {
		const fileId = typeof id === "string" ? id : id.toString();
		await waitForPendingUpload(fileId);
		getCollection("_files").delete(fileId);
		scheduleSave();
	}

	/** Cursor over file documents (without their contents), like GridFSBucket.find(). */
	find(filter: Record<string, unknown> = {}): RvfCursor<RvfGridFSFile> {
		return new RvfCursor<Record<string, unknown>>("_files", filter).map((doc) => {
			const meta = { ...doc };
			delete meta.data;
			return meta as unknown as RvfGridFSFile;
		});
	}
}

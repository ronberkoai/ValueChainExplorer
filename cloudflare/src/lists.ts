// The user's watchlists, kept in the storage of the Worker's one Durable Object. The same rules as the backend's user.py.
export type Row = Record<string, string | number | null>;
/** Run one statement and give its rows back. */
export type Sql = (query: string, ...args: (string | number | null)[]) => Row[];

export type Kind = "company" | "segment";
export type Look = { at: string; close: string | null };
export type Watch = { lists: { id: number; name: string; items: { kind: Kind; id: string; added: string }[] }[]; seen: string | null; close: string | null; new: number };

export const FIRST_LIST = "My watchlist";
const MAX_NAME = 60;

/** A request the user or the app can put right; `status` is the HTTP status. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const noList = () => new Refused(404, "Not found: that list");

export function setUp(sql: Sql) {
  sql("CREATE TABLE IF NOT EXISTS watchlist (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE)");
  sql(`CREATE TABLE IF NOT EXISTS watch_item (list_id INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('company', 'segment')),
    id TEXT NOT NULL, added TEXT NOT NULL, PRIMARY KEY (list_id, kind, id))`);
  sql("CREATE TABLE IF NOT EXISTS setting (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  sql("CREATE TABLE IF NOT EXISTS wrong_password (who TEXT NOT NULL, at INTEGER NOT NULL)");
}

export const now = () => new Date().toISOString().slice(0, 19) + "+00:00"; // as the backend writes times: they are compared as text

export function get<T>(sql: Sql, key: string): T | null {
  const [r] = sql("SELECT value FROM setting WHERE key=?", key);
  return r ? (JSON.parse(r.value as string) as T) : null;
}
export const put = (sql: Sql, key: string, value: unknown) => void sql("INSERT OR REPLACE INTO setting VALUES (?,?)", key, JSON.stringify(value));

export function all(sql: Sql): Watch {
  if (!sql("SELECT 1 FROM watchlist").length) sql("INSERT INTO watchlist (name) VALUES (?)", FIRST_LIST);
  const lists = sql("SELECT id, name FROM watchlist ORDER BY id").map((r) => ({ id: r.id as number, name: r.name as string, items: [] as Watch["lists"][number]["items"] }));
  const byId = new Map(lists.map((l) => [l.id, l.items]));
  for (const r of sql("SELECT list_id, kind, id, added FROM watch_item ORDER BY added, rowid")) {
    byId.get(r.list_id as number)?.push({ kind: r.kind as Kind, id: r.id as string, added: r.added as string });
  }
  const seen = get<Look>(sql, "seen");
  return { lists, seen: seen?.at ?? null, close: seen?.close ?? null, new: 0 }; // the browser counts what is new
}

/** Everything followed on any list, without the names of the lists. */
export const followed = (sql: Sql) => sql("SELECT DISTINCT kind, id FROM watch_item ORDER BY kind, id").map((r): [Kind, string] => [r.kind as Kind, r.id as string]);

function nameFor(sql: Sql, name: unknown, id = 0): string {
  const n = typeof name === "string" ? name.split(/\s+/).filter(Boolean).join(" ") : "";
  if (!n || n.length > MAX_NAME) throw new Refused(422, `A list needs a name of up to ${MAX_NAME} characters.`);
  if (sql("SELECT 1 FROM watchlist WHERE name=? AND id<>?", n, id).length) throw new Refused(422, "There is already a list with that name.");
  return n;
}
const mustExist = (sql: Sql, id: number) => {
  if (!sql("SELECT 1 FROM watchlist WHERE id=?", id).length) throw noList();
};

export const addList = (sql: Sql, name: unknown): number => sql("INSERT INTO watchlist (name) VALUES (?) RETURNING id", nameFor(sql, name))[0].id as number;
export function renameList(sql: Sql, id: number, name: unknown) {
  mustExist(sql, id);
  sql("UPDATE watchlist SET name=? WHERE id=?", nameFor(sql, name, id), id);
}
export function deleteList(sql: Sql, id: number) {
  mustExist(sql, id);
  sql("DELETE FROM watch_item WHERE list_id=?", id);
  sql("DELETE FROM watchlist WHERE id=?", id);
}
export function follow(sql: Sql, list: number, kind: Kind, id: string) {
  mustExist(sql, list);
  sql("INSERT OR IGNORE INTO watch_item VALUES (?,?,?,?)", list, kind, id, now());
}
export const unfollow = (sql: Sql, list: number, kind: Kind, id: string) => void sql("DELETE FROM watch_item WHERE list_id=? AND kind=? AND id=?", list, kind, id);

/** One change to the lists, as the API's paths name it; gives the answer to send. */
export function change(sql: Sql, method: string, path: string, body: Record<string, unknown>): Watch & { id?: number } {
  let m: RegExpExecArray | null;
  let id: number | undefined;
  if (method === "POST" && path === "/api/watch/lists") id = addList(sql, body.name);
  else if (method === "POST" && path === "/api/watch/seen") {
    const close = typeof body.close === "string" && /^\d{4}-\d\d-\d\d$/.test(body.close) ? body.close : null;
    put(sql, "seen", { at: now(), close } satisfies Look);
  } else if ((m = /^\/api\/watch\/lists\/(\d{1,9})$/.exec(path)) && method === "PATCH") renameList(sql, Number(m[1]), body.name);
  else if (m && method === "DELETE") deleteList(sql, Number(m[1]));
  else if ((m = /^\/api\/watch\/lists\/(\d{1,9})\/(company|segment)\/([A-Za-z0-9.-]{1,120})$/.exec(path)) && (method === "PUT" || method === "DELETE")) {
    (method === "PUT" ? follow : unfollow)(sql, Number(m[1]), m[2] as Kind, m[3]);
  } else throw new Refused(404, "Not found");
  return { ...(id === undefined ? {} : { id }), ...all(sql) };
}

import { describe, expect, it } from "vitest";
import type { CompanyCustomers, FiledCustomer, FiledLink, ModelLink } from "./api";
import { customerName, headline, share } from "./Customers";
import { filedEdges } from "./flows";

const seg = (id: string, level: number, parent_id: string | null) => ({ id, level, parent_id, name: id }) as ModelLink;
const link = (seller: string, buyer: string, from: string, to: string, share: number) => ({ seller, buyer, from, to, share, scope: "" }) as FiledLink;
const cust = (x: Partial<FiledCustomer>): FiledCustomer => ({ member: "m", scope: "", kind: "named", name: "Apple", buyer: null, share: null, prior1: null, prior2: null, receivables: null, in_text: 0, ...x });

describe("filedEdges", () => {
  const m = {
    links: [seg("A", 1, null), seg("B", 1, null), seg("a1", 2, "A"), seg("a2", 2, "A"), seg("b1", 2, "B")],
    customers: { links: [link("X", "Y", "a1", "b1", 0.2), link("Z", "Y", "a2", "b1", 0.9), link("X", "Z", "a1", "a2", 0.1)], others: [] },
  };
  it("rolls links up to the level shown, strongest first", () => {
    const e = filedEdges(m, 1);
    expect(e.get("A>B")!.links.map((l) => l.seller)).toEqual(["Z", "X"]);
    expect(e.get("A>A")!.links).toHaveLength(1); // inside one segment: listed, not drawn
    expect([...filedEdges(m, 2).keys()].sort()).toEqual(["a1>a2", "a1>b1", "a2>b1"]);
  });
  it("has none in a snapshot made before customer links", () => {
    expect(filedEdges({ links: m.links }, 1).size).toBe(0);
  });
});

describe("wording", () => {
  const data = (customers: FiledCustomer[], top: number | null): CompanyCustomers => ({ filing: { form: "10-K", period: "2026-03-28", filed: "", url: "" }, customers, top, suppliers: [] });
  it("keeps a decimal only where the filing gives one", () => {
    expect([share(0.91), share(0.04), share(0.042), share(0.117)]).toEqual(["91%", "4%", "4.2%", "12%"]);
  });
  it("never presents an unnamed customer as a name", () => {
    expect(customerName(cust({ kind: "unnamed", name: "Customer One" }))).toBe('Not named ("Customer One")');
    expect(headline("Nvidia", data([cust({ kind: "unnamed", name: "Customer One", share: 0.22 })], 0.22))).toBe("Largest customer: one the report does not name, 22% of revenue.");
  });
  it("does not take a group or a share of one segment for the largest customer", () => {
    const only = [cust({ kind: "group", name: "Ten Largest Customers", share: 0.6 }), cust({ share: 0.5, scope: "Services" })];
    expect(headline("X", data(only, null))).toContain("no single customer's share of total revenue");
    expect(headline("X", data([cust({ share: 0.91 })], 0.91))).toBe("Largest customer: Apple, 91% of revenue.");
  });
});

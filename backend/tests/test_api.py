from fastapi.testclient import TestClient

from vce.api import create_app


def test_endpoints(con, tmp_path):
    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text("<html>app</html>")
    c = TestClient(create_app(con, web_dist=tmp_path))
    assert [m["key"] for m in c.get("/api/metrics").json()][:2] == ["gross_margin", "operating_margin"]
    assert c.get("/api/chains").json()[0]["levels"] == [1, 2, 3]
    model = c.get("/api/chains/ai?pure=0.7&sig=0.2").json()
    assert len(model["links"]) == 78 and model["rules"]["pure"] == 0.7
    link = c.get("/api/links/f-ai-compute-silicon-gpus-asics").json()
    assert link["companies"][0]["ticker"] == "NVDA" and link["pillar_id"] == "c-semiconductors-and-compute"
    assert c.get("/api/companies/TSM").json()["name"] == "TSMC"
    assert c.get("/api/search?q=nvi").json()[0]["ticker"] == "NVDA"
    assert c.get("/api/links/nope").status_code == 404
    assert c.get("/api/chains/ai?pure=2").status_code == 422
    assert c.get("/chain/ai?link=x").text == "<html>app</html>"  # client-side route
    rep = c.get("/api/health").json()
    assert rep["companies"] > 1000 and {f["check"] for f in rep["findings"]} <= {k["key"] for k in rep["checks"]}

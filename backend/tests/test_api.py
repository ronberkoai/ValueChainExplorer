from fastapi.testclient import TestClient

from vce.api import create_app


def test_endpoints(con, tmp_path):
    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text("<html>app</html>")
    c = TestClient(create_app(con, web_dist=tmp_path))
    assert [m["key"] for m in c.get("/api/metrics").json()][:2] == ["gross_margin", "operating_margin"]
    assert c.get("/api/chains").json()[0]["levels"] == [1, 2, 3]
    assert len(c.get("/api/chains/semis?level=3").json()["links"]) == 11
    assert c.get("/api/links/f-ai").json()["companies"][0]["ticker"] == "NVDA"
    assert c.get("/api/companies/TSM").json()["name"] == "TSMC"
    assert c.get("/api/search?q=nvi").json()[0]["ticker"] == "NVDA"
    assert c.get("/api/links/nope").status_code == 404
    assert c.get("/api/chains/semis?level=9").status_code == 404
    assert c.get("/chain/semis?link=f-fd").text == "<html>app</html>"  # client-side route

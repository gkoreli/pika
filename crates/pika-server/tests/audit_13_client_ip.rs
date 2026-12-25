//! Client address contracts: a client cannot choose the address that login limits, the session
//! list, and visitor analytics see, and each analytics mode reads only its own source.

mod common;

use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode};
use common::{json_body, test_config};
use pika::ServerRuntime;
use pika::config::{AuthMode, VisitorAnalytics};
use pika::http::router;
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

const PROXY: &str = "10.0.0.9:40000";
const XFF: &str = "x-forwarded-for";
const CF_IP: &str = "cf-connecting-ip";
const CF_COUNTRY: &str = "cf-ipcountry";

fn password() -> String {
    ["correct", "horse", "battery"].join("-")
}

/// Like `common::send`, but with the socket peer that `oneshot` does not provide.
async fn send_from(
    app: &Router,
    peer: &str,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
    payload: Option<Value>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let peer: SocketAddr = peer.parse().unwrap();
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .extension(ConnectInfo(peer));
    if payload.is_some() {
        req = req.header("content-type", "application/json");
    }
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let body = payload.map_or_else(Body::empty, |p| Body::from(p.to_string()));
    let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
    let (status, hdrs) = (resp.status(), resp.headers().clone());
    let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
        .await
        .unwrap()
        .to_vec();
    (status, hdrs, bytes)
}

struct LoginServer {
    _dir: TempDir,
    rt: ServerRuntime,
    app: Router,
}

impl LoginServer {
    fn start(trust_proxy: bool) -> Self {
        let dir = TempDir::new().unwrap();
        let mut cfg = test_config(&dir);
        cfg.auth = AuthMode::Password;
        cfg.password = Some(password());
        cfg.trust_proxy = trust_proxy;
        let rt = ServerRuntime::open(cfg).unwrap();
        let app = router(rt.app_state());
        Self { _dir: dir, rt, app }
    }

    async fn wrong_login(&self, peer: &str, headers: &[(&str, &str)]) -> u16 {
        let body = json!({ "password": "wrong" });
        send_from(&self.app, peer, Method::POST, "/api/v1/login", headers, Some(body))
            .await
            .0
            .as_u16()
    }

    /// Six wrong logins that must count as one client: five failures, then the limit.
    #[track_caller]
    fn assert_statuses(got: &[u16], what: &str) {
        assert_eq!(got, [401, 401, 401, 401, 401, 429], "{what}");
    }
}

#[tokio::test]
async fn audit_13_changing_untrusted_headers_does_not_escape_the_login_limit() {
    let srv = LoginServer::start(true);
    let mut got = Vec::new();
    for i in 1..=6 {
        let cf = format!("198.51.100.{i}");
        let xff = format!("192.0.2.{i}, 203.0.113.7");
        got.push(srv.wrong_login(PROXY, &[(CF_IP, &cf), (XFF, &xff)]).await);
    }
    LoginServer::assert_statuses(&got, "same rightmost entry");

    let other = [(CF_IP, "198.51.100.1"), (XFF, "192.0.2.1, 203.0.113.8")];
    assert_eq!(srv.wrong_login(PROXY, &other).await, 401);
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_the_last_forwarded_line_names_the_client() {
    let srv = LoginServer::start(true);
    let mut got = Vec::new();
    for i in 1..=6 {
        let sent_by_client = format!("192.0.2.{i}");
        got.push(srv.wrong_login(PROXY, &[(XFF, &sent_by_client), (XFF, "203.0.113.7")]).await);
    }
    LoginServer::assert_statuses(&got, "same last line");

    let swapped = [(XFF, "203.0.113.7"), (XFF, "203.0.113.8")];
    assert_eq!(srv.wrong_login(PROXY, &swapped).await, 401);
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_an_unusable_forwarded_entry_counts_as_the_peer() {
    let srv = LoginServer::start(true);
    let unusable: [&[(&str, &str)]; 6] = [
        &[(XFF, "192.0.2.1, unknown")],
        &[(XFF, "192.0.2.2, 203.0.113.7:4711")],
        &[(XFF, "192.0.2.3, [2001:db8::1]:443")],
        &[(XFF, "192.0.2.4, ")],
        &[(XFF, "192.0.2.5"), (XFF, "")],
        &[],
    ];
    let mut got = Vec::new();
    for headers in unusable {
        got.push(srv.wrong_login(PROXY, headers).await);
    }
    LoginServer::assert_statuses(&got, "socket peer");

    assert_eq!(srv.wrong_login("10.0.0.10:40000", unusable[0]).await, 401);
    assert_eq!(srv.wrong_login(PROXY, &[(XFF, "192.0.2.1")]).await, 401);
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_without_trust_proxy_no_header_names_the_client() {
    let srv = LoginServer::start(false);
    let mut got = Vec::new();
    for i in 1..=6 {
        let fake = format!("198.51.100.{i}");
        got.push(srv.wrong_login("203.0.113.7:1000", &[(CF_IP, &fake), (XFF, &fake)]).await);
    }
    LoginServer::assert_statuses(&got, "same peer");

    let blocked = [(CF_IP, "203.0.113.7"), (XFF, "203.0.113.7")];
    assert_eq!(srv.wrong_login("203.0.113.8:1000", &blocked).await, 401);
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_ipv4_and_its_mapped_form_share_a_counter() {
    let forms = ["203.0.113.7", "::ffff:203.0.113.7", "::ffff:cb00:7107"];
    let srv = LoginServer::start(true);
    let mut got = Vec::new();
    for form in forms.iter().cycle().take(6) {
        got.push(srv.wrong_login(PROXY, &[(XFF, form)]).await);
    }
    LoginServer::assert_statuses(&got, "forwarded");
    assert_eq!(srv.wrong_login(PROXY, &[(XFF, "::ffff:203.0.113.8")]).await, 401);
    srv.rt.shutdown().await;

    let srv = LoginServer::start(false);
    let mut got = Vec::new();
    for peer in ["203.0.113.7:1000", "[::ffff:203.0.113.7]:1000"].iter().cycle().take(6) {
        got.push(srv.wrong_login(peer, &[]).await);
    }
    LoginServer::assert_statuses(&got, "peer");
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_ipv6_clients_are_counted_by_their_64() {
    let srv = LoginServer::start(true);
    let mut got = Vec::new();
    for i in 1..=6 {
        let addr = format!("2001:db8:1:2:{i}::{i}");
        got.push(srv.wrong_login(PROXY, &[(XFF, &addr)]).await);
    }
    LoginServer::assert_statuses(&got, "same /64");
    assert_eq!(srv.wrong_login(PROXY, &[(XFF, "2001:db8:1:3::1")]).await, 401);
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_sessions_and_owner_tokens_show_the_full_canonical_address() {
    let srv = LoginServer::start(true);
    let mut cookie = String::new();
    for (sent, shown) in [
        ("::ffff:203.0.113.7", "203.0.113.7"),
        ("2001:0DB8:0001:0002:0000:0000:0000:00AB", "2001:db8:1:2::ab"),
    ] {
        let headers = [(CF_IP, "198.51.100.1"), (XFF, sent)];
        let body = json!({ "password": password() });
        let (st, hdrs, _) =
            send_from(&srv.app, PROXY, Method::POST, "/api/v1/login", &headers, Some(body)).await;
        assert_eq!(st, StatusCode::OK);
        let set_cookie = hdrs["set-cookie"].to_str().unwrap();
        cookie = set_cookie.split(';').next().unwrap().to_owned();

        let (st, _, body) = send_from(
            &srv.app, PROXY, Method::GET, "/api/v1/auth/sessions", &[("cookie", &cookie)], None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let list = json_body(&body);
        let items = list["items"].as_array().unwrap();
        let current = items.iter().find(|s| s["current"] == true).unwrap();
        assert_eq!(current["ip"], shown);
    }

    let (st, _, body) = send_from(
        &srv.app, PROXY, Method::POST, "/api/v1/auth/clients", &[("cookie", &cookie)],
        Some(json!({ "name": "cli" })),
    )
    .await;
    assert!(st.is_success(), "{st}");
    let bearer = format!("Bearer {}", json_body(&body)["token"].as_str().unwrap());
    let headers = [
        ("authorization", bearer.as_str()),
        (CF_IP, "198.51.100.1"),
        (XFF, "192.0.2.1, 2001:0db8:1:2::00ab"),
    ];
    let (st, _, _) = send_from(&srv.app, PROXY, Method::GET, "/api/v1/me", &headers, None).await;
    assert_eq!(st, StatusCode::OK);
    let (_, _, body) = send_from(
        &srv.app, PROXY, Method::GET, "/api/v1/auth/clients", &[("cookie", &cookie)], None,
    )
    .await;
    assert_eq!(json_body(&body)["items"][0]["lastIp"], "2001:db8:1:2::ab");
    srv.rt.shutdown().await;
}

/// Views by country (`""` when unknown) as `(views, dailyVisitors)`, and the overall visitors.
type Origins = (BTreeMap<String, (i64, i64)>, i64);

/// Reports the origins after one view for each way the Cloudflare headers can relate to the
/// forwarded address, all from the same socket peer and browser.
async fn origins_after_views(mode: VisitorAnalytics, trust_proxy: bool) -> Origins {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.trust_proxy = trust_proxy;
    cfg.visitor_analytics = mode;
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());

    let views: [&[(&str, &str)]; 8] = [
        // Matching, also when only one side is IPv4-mapped.
        &[(XFF, "203.0.113.1"), (CF_IP, "203.0.113.1"), (CF_COUNTRY, "DE")],
        &[(XFF, "203.0.113.1"), (CF_IP, "::ffff:203.0.113.1"), (CF_COUNTRY, "DE")],
        // Differing.
        &[(XFF, "203.0.113.2"), (CF_IP, "198.51.100.2"), (CF_COUNTRY, "FR")],
        // Duplicated address, then duplicated country.
        &[(XFF, "203.0.113.3"), (CF_IP, "203.0.113.3"), (CF_IP, "203.0.113.3"), (CF_COUNTRY, "IT")],
        &[(XFF, "203.0.113.4"), (CF_IP, "203.0.113.4"), (CF_COUNTRY, "ES"), (CF_COUNTRY, "ES")],
        // Missing address, then no header at all.
        &[(XFF, "203.0.113.5"), (CF_COUNTRY, "NL")],
        &[],
        // Matching the socket peer, which is not a forwarded address.
        &[(CF_IP, "10.0.0.9"), (CF_COUNTRY, "SE")],
    ];
    for headers in views {
        let mut headers = headers.to_vec();
        headers.push(("user-agent", "browser"));
        let body = json!({ "page": "gallery" });
        let (st, _, _) =
            send_from(&app, PROXY, Method::POST, "/api/public/visitor-view", &headers, Some(body))
                .await;
        assert_eq!(st, StatusCode::NO_CONTENT);
    }

    let (st, _, body) =
        send_from(&app, PROXY, Method::GET, "/api/v1/visitor-origins", &[], None).await;
    assert_eq!(st, StatusCode::OK);
    rt.shutdown().await;
    let report = json_body(&body);
    assert_eq!(report["views"], 8);
    let countries = report["countries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            (
                c["country"].as_str().unwrap_or("").to_owned(),
                (c["views"].as_i64().unwrap(), c["dailyVisitors"].as_i64().unwrap()),
            )
        })
        .collect();
    (countries, report["dailyVisitors"].as_i64().unwrap())
}

fn origins(countries: &[(&str, (i64, i64))], visitors: i64) -> Origins {
    let countries = countries.iter().map(|(c, n)| ((*c).to_owned(), *n)).collect();
    (countries, visitors)
}

#[tokio::test]
async fn audit_13_direct_visitors_are_the_socket_peer_without_a_country() {
    let expected = origins(&[("", (8, 1))], 1);
    for (mode, trust_proxy) in [
        (VisitorAnalytics::Auto, false),
        (VisitorAnalytics::Direct, false),
        (VisitorAnalytics::Direct, true),
    ] {
        assert_eq!(origins_after_views(mode, trust_proxy).await, expected, "{mode:?} {trust_proxy}");
    }
}

#[tokio::test]
async fn audit_13_proxy_visitors_are_the_forwarded_address_without_a_country() {
    let got = origins_after_views(VisitorAnalytics::Proxy, true).await;
    assert_eq!(got, origins(&[("", (8, 6))], 6));
}

#[tokio::test]
async fn audit_13_auto_visitors_have_a_country_only_when_cloudflare_agrees_with_the_proxy() {
    let got = origins_after_views(VisitorAnalytics::Auto, true).await;
    assert_eq!(got, origins(&[("", (6, 5)), ("DE", (2, 1))], 6));
}

#[tokio::test]
async fn audit_13_cloudflare_visitors_are_the_cloudflare_address_and_country() {
    let got = origins_after_views(VisitorAnalytics::Cloudflare, true).await;
    // The views without a single valid address share one visitor.
    let expected = [
        ("", (2, 2)),
        ("DE", (2, 1)),
        ("FR", (1, 1)),
        ("IT", (1, 1)),
        ("NL", (1, 1)),
        ("SE", (1, 1)),
    ];
    assert_eq!(got, origins(&expected, 5));
}

#[test]
fn audit_13_forwarded_visitor_modes_still_require_trust_proxy() {
    for mode in [VisitorAnalytics::Proxy, VisitorAnalytics::Cloudflare] {
        let dir = TempDir::new().unwrap();
        let mut cfg = test_config(&dir);
        cfg.visitor_analytics = mode;
        let err = ServerRuntime::open(cfg).err().expect("must refuse to start");
        assert!(err.to_string().contains("--trust-proxy"), "{err}");
    }
}

/// Sends one wrong login through the proxy with `X-Forwarded-For` lines that need not be ASCII:
/// HTTP allows the bytes 0x80-0xFF in a header value, and proxies pass them on.
async fn wrong_login_with_raw_lines(srv: &LoginServer, lines: &[&[u8]]) -> u16 {
    let mut req = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/login")
        .extension(ConnectInfo(PROXY.parse::<SocketAddr>().unwrap()))
        .header("content-type", "application/json");
    for line in lines {
        req = req.header(XFF, HeaderValue::from_bytes(line).unwrap());
    }
    let body = Body::from(json!({ "password": "wrong" }).to_string());
    let resp = srv.app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
    resp.status().as_u16()
}

#[tokio::test]
async fn audit_13_a_non_ascii_entry_does_not_hide_the_proxys_entry_on_its_line() {
    let srv = LoginServer::start(true);
    let mut got = Vec::new();
    for _ in 0..5 {
        got.push(wrong_login_with_raw_lines(&srv, &[b"203.0.113.7"]).await);
    }
    // The client sent the byte 0xE9 and the proxy appended the address to that line.
    got.push(wrong_login_with_raw_lines(&srv, &[b"\xE9, 203.0.113.7"]).await);
    LoginServer::assert_statuses(&got, "same rightmost entry");
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_a_non_ascii_last_line_does_not_expose_an_earlier_line() {
    let srv = LoginServer::start(true);
    let mut got = Vec::new();
    for i in 1..=6 {
        let chosen = format!("192.0.2.{i}");
        let lines: [&[u8]; 2] = [chosen.as_bytes(), b"\xE9, 203.0.113.7"];
        got.push(wrong_login_with_raw_lines(&srv, &lines).await);
    }
    LoginServer::assert_statuses(&got, "same last line");
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_nothing_left_of_the_last_entry_changes_the_client() {
    let srv = LoginServer::start(true);
    let long = format!("{}203.0.113.7", "192.0.2.1, ".repeat(5_000));
    let mut many_lines = vec![(XFF, "192.0.2.1"); 90];
    many_lines.push((XFF, "203.0.113.7"));
    let noise: [&[(&str, &str)]; 6] = [
        &[(XFF, "not an address, 203.0.113.7")],
        &[(XFF, ",,, ,203.0.113.7")],
        &[(XFF, "\"192.0.2.1, 203.0.113.7")],
        &[(XFF, "10.0.0.9,\t203.0.113.7 ")],
        &[(XFF, &long)],
        &many_lines,
    ];
    let mut got = Vec::new();
    for headers in noise {
        got.push(srv.wrong_login(PROXY, headers).await);
    }
    LoginServer::assert_statuses(&got, "same rightmost entry");
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_a_login_clears_the_failures_of_its_64_only() {
    let srv = LoginServer::start(true);
    let (first, neighbour, other) = ("2001:db8:1:2::1", "2001:db8:1:2:ffff::2", "2001:db8:1:3::1");
    for _ in 0..4 {
        assert_eq!(srv.wrong_login(PROXY, &[(XFF, first)]).await, 401);
        assert_eq!(srv.wrong_login(PROXY, &[(XFF, other)]).await, 401);
    }
    let body = json!({ "password": password() });
    let (st, _, _) =
        send_from(&srv.app, PROXY, Method::POST, "/api/v1/login", &[(XFF, neighbour)], Some(body)).await;
    assert_eq!(st, StatusCode::OK);

    let mut got = Vec::new();
    for _ in 0..6 {
        got.push(srv.wrong_login(PROXY, &[(XFF, first)]).await);
    }
    LoginServer::assert_statuses(&got, "cleared /64");
    assert_eq!(srv.wrong_login(PROXY, &[(XFF, other)]).await, 401);
    assert_eq!(srv.wrong_login(PROXY, &[(XFF, other)]).await, 429);
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_visitor_modes_do_not_change_the_login_address() {
    for mode in [
        VisitorAnalytics::Off,
        VisitorAnalytics::Auto,
        VisitorAnalytics::Direct,
        VisitorAnalytics::Proxy,
        VisitorAnalytics::Cloudflare,
    ] {
        let dir = TempDir::new().unwrap();
        let mut cfg = test_config(&dir);
        cfg.auth = AuthMode::Password;
        cfg.password = Some(password());
        cfg.trust_proxy = true;
        cfg.visitor_analytics = mode;
        let rt = ServerRuntime::open(cfg).unwrap();
        let app = router(rt.app_state());
        let srv = LoginServer { _dir: dir, rt, app };

        let mut got = Vec::new();
        for i in 1..=6 {
            let cf = format!("198.51.100.{i}");
            got.push(srv.wrong_login(PROXY, &[(CF_IP, &cf), (XFF, "203.0.113.7")]).await);
        }
        LoginServer::assert_statuses(&got, &format!("{mode:?}"));
        let other = [(CF_IP, "198.51.100.1"), (XFF, "203.0.113.8")];
        assert_eq!(srv.wrong_login(PROXY, &other).await, 401, "{mode:?}");
        srv.rt.shutdown().await;
    }
}

/// A server whose backend trusts `CF-Connecting-IP`, as Edge configures it.
fn start_with_trusted_cloudflare() -> LoginServer {
    let mut srv = LoginServer::start(true);
    let mut backend = (*srv.rt.backend_config).clone();
    backend.trust_cf_connecting_ip = true;
    srv.rt.backend_config = Arc::new(backend);
    srv.app = router(srv.rt.app_state());
    srv
}

#[tokio::test]
async fn audit_13_a_trusted_cloudflare_address_is_limited_like_any_other() {
    let srv = start_with_trusted_cloudflare();
    for (forms, other) in [
        (["203.0.113.7", "::ffff:203.0.113.7"], "203.0.113.8"),
        (["2001:db8:1:2::1", "2001:DB8:1:2:ffff::2"], "2001:db8:1:3::1"),
    ] {
        let mut got = Vec::new();
        for (i, form) in forms.iter().cycle().take(6).enumerate() {
            let xff = format!("192.0.2.{i}");
            got.push(srv.wrong_login(PROXY, &[(CF_IP, form), (XFF, &xff)]).await);
        }
        LoginServer::assert_statuses(&got, "same Cloudflare client");
        assert_eq!(srv.wrong_login(PROXY, &[(CF_IP, other), (XFF, "192.0.2.1")]).await, 401);
    }
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_an_unusable_cloudflare_address_falls_back_to_the_forwarded_one() {
    let srv = start_with_trusted_cloudflare();
    let unusable: [&[(&str, &str)]; 6] = [
        &[],
        &[(CF_IP, "")],
        &[(CF_IP, "unknown")],
        &[(CF_IP, "198.51.100.1:443")],
        &[(CF_IP, "198.51.100.1, 198.51.100.1")],
        &[(CF_IP, "198.51.100.1"), (CF_IP, "198.51.100.1")],
    ];
    let mut got = Vec::new();
    for cloudflare in unusable {
        let mut headers = cloudflare.to_vec();
        headers.push((XFF, "192.0.2.1, 203.0.113.7"));
        got.push(srv.wrong_login(PROXY, &headers).await);
    }
    LoginServer::assert_statuses(&got, "rightmost entry");
    srv.rt.shutdown().await;
}

#[tokio::test]
async fn audit_13_every_authenticated_route_records_the_forwarded_address() {
    let srv = LoginServer::start(true);
    let body = json!({ "password": password() });
    let (st, hdrs, _) =
        send_from(&srv.app, PROXY, Method::POST, "/api/v1/login", &[], Some(body)).await;
    assert_eq!(st, StatusCode::OK);
    let cookie = hdrs["set-cookie"].to_str().unwrap().split(';').next().unwrap().to_owned();
    let (st, _, body) = send_from(
        &srv.app, PROXY, Method::POST, "/api/v1/auth/clients", &[("cookie", &cookie)],
        Some(json!({ "name": "cli" })),
    )
    .await;
    assert!(st.is_success(), "{st}");
    let bearer = format!("Bearer {}", json_body(&body)["token"].as_str().unwrap());

    for (i, (method, uri)) in [
        (Method::GET, "/api/v1/me"),
        (Method::GET, "/api/v1/sessions"),
        (Method::POST, "/api/v1/login"),
        (Method::POST, "/api/v1/logout"),
    ]
    .into_iter()
    .enumerate()
    {
        let xff = format!("192.0.2.1, ::ffff:203.0.113.{}", i + 1);
        let headers = [("authorization", bearer.as_str()), (CF_IP, "198.51.100.1"), (XFF, &xff)];
        let payload = (method == Method::POST).then(|| json!({}));
        send_from(&srv.app, PROXY, method, uri, &headers, payload).await;
        let (_, _, body) = send_from(
            &srv.app, PROXY, Method::GET, "/api/v1/auth/clients", &[("cookie", &cookie)], None,
        )
        .await;
        let shown = &json_body(&body)["items"][0]["lastIp"];
        assert_eq!(*shown, format!("203.0.113.{}", i + 1), "{uri}");
    }
    srv.rt.shutdown().await;
}

/// The `(country, views, dailyVisitors)` rows after gallery views with the given headers.
async fn countries_after(
    mode: VisitorAnalytics,
    views: &[&[(&str, &[u8])]],
) -> Vec<(Option<String>, i64, i64)> {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.trust_proxy = true;
    cfg.visitor_analytics = mode;
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());
    for headers in views {
        let mut req = Request::builder()
            .method(Method::POST)
            .uri("/api/public/visitor-view")
            .extension(ConnectInfo(PROXY.parse::<SocketAddr>().unwrap()))
            .header("content-type", "application/json");
        for (k, v) in *headers {
            req = req.header(*k, HeaderValue::from_bytes(v).unwrap());
        }
        let body = Body::from(json!({ "page": "gallery" }).to_string());
        let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
        assert_eq!(resp.status(), StatusCode::NO_CONTENT);
    }
    let (_, _, body) =
        send_from(&app, PROXY, Method::GET, "/api/v1/visitor-origins", &[], None).await;
    rt.shutdown().await;
    json_body(&body)["countries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            (
                c["country"].as_str().map(str::to_owned),
                c["views"].as_i64().unwrap(),
                c["dailyVisitors"].as_i64().unwrap(),
            )
        })
        .collect()
}

#[tokio::test]
async fn audit_13_auto_compares_whole_ipv6_addresses() {
    let same_address: &[(&str, &[u8])] = &[
        (XFF, b"2001:db8:1:2::ab"),
        (CF_IP, b"2001:0DB8:0001:0002:0:0:0:00AB"),
        (CF_COUNTRY, b"DE"),
    ];
    let same_64_only: &[(&str, &[u8])] =
        &[(XFF, b"2001:db8:1:2::ab"), (CF_IP, b"2001:db8:1:2::ac"), (CF_COUNTRY, b"DE")];
    let got = countries_after(VisitorAnalytics::Auto, &[same_address]).await;
    assert_eq!(got, [(Some("DE".to_owned()), 1, 1)]);
    let got = countries_after(VisitorAnalytics::Auto, &[same_64_only]).await;
    assert_eq!(got, [(None, 1, 1)]);
}

#[tokio::test]
async fn audit_13_a_country_sent_twice_is_unknown_when_one_line_is_not_ascii() {
    let twice: &[(&str, &[u8])] = &[
        (XFF, b"203.0.113.7"),
        (CF_IP, b"203.0.113.7"),
        (CF_COUNTRY, b"\xE9"),
        (CF_COUNTRY, b"DE"),
    ];
    let cloudflare = countries_after(VisitorAnalytics::Cloudflare, &[twice]).await;
    let auto = countries_after(VisitorAnalytics::Auto, &[twice]).await;
    assert_eq!([cloudflare, auto], [[(None, 1, 1)], [(None, 1, 1)]], "[cloudflare, auto]");
}

#[tokio::test]
async fn audit_13_off_records_no_view() {
    let view: &[(&str, &[u8])] =
        &[(XFF, b"203.0.113.7"), (CF_IP, b"203.0.113.7"), (CF_COUNTRY, b"DE")];
    assert_eq!(countries_after(VisitorAnalytics::Off, &[view]).await, []);
}

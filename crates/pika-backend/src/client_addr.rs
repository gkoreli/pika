//! The address a request counts under. A forwarding header is read only where the configuration
//! trusts it, and only the part the trusted hop wrote; every address is canonical, so an
//! IPv4-mapped IPv6 address is its IPv4 address.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use crate::auth::WorkerConfig;

/// Where visitor analytics takes a visitor's address and country from. It does not change the
/// client address that authentication uses.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum VisitorSource {
    /// `Direct` without a trusted proxy. With one, `Proxy` plus the Cloudflare country of requests
    /// whose `CF-Connecting-IP` is the forwarded address.
    #[default]
    Auto,
    /// The socket peer.
    Direct,
    /// The rightmost `X-Forwarded-For` entry, else the socket peer.
    Proxy,
    /// `CF-Connecting-IP` and `CF-IPCountry`.
    Cloudflare,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VisitorOrigin<'a> {
    /// `None` when the source names no valid address.
    pub addr: Option<IpAddr>,
    /// The country header as sent; `None` when the source has no country.
    pub country: Option<&'a str>,
}

/// Parses a bare IP address. A port, brackets, or a zone make it invalid.
pub fn parse_addr(raw: &str) -> Option<IpAddr> {
    raw.trim().parse::<IpAddr>().ok().map(|addr| addr.to_canonical())
}

/// The key a per-client limit counts `addr` under: the IPv4 address, or the IPv6 /64, because one
/// IPv6 client usually controls a whole /64.
pub fn limiter_key(addr: IpAddr) -> String {
    match addr.to_canonical() {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            let [a, b, c, d, ..] = v6.segments();
            format!("{}/64", Ipv6Addr::new(a, b, c, d, 0, 0, 0, 0))
        }
    }
}

fn header_lines<'a>(
    headers: &'a [(String, String)],
    name: &str,
) -> impl DoubleEndedIterator<Item = &'a str> {
    headers
        .iter()
        .filter(move |(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

/// The value of a header that was sent exactly once.
fn single_header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let mut lines = header_lines(headers, name);
    let value = lines.next()?;
    lines.next().is_none().then_some(value)
}

fn cloudflare_addr(headers: &[(String, String)]) -> Option<IpAddr> {
    parse_addr(single_header(headers, "cf-connecting-ip")?)
}

/// The last entry of the last `X-Forwarded-For` line: a proxy may add a line instead of extending
/// the first. Anything further left is the client's own claim and is never used instead.
fn forwarded_addr(headers: &[(String, String)]) -> Option<IpAddr> {
    let last_line = header_lines(headers, "x-forwarded-for").next_back()?;
    parse_addr(last_line.rsplit(',').next()?)
}

/// The client address that authentication, login limits, and the session list use.
pub fn client_addr(
    headers: &[(String, String)],
    peer_ip: Option<&str>,
    cfg: &WorkerConfig,
) -> IpAddr {
    let cloudflare = if cfg.trust_cf_connecting_ip {
        cloudflare_addr(headers)
    } else {
        None
    };
    let forwarded = || {
        if cfg.trust_proxy {
            forwarded_addr(headers)
        } else {
            None
        }
    };
    cloudflare
        .or_else(forwarded)
        .or_else(|| peer_ip.and_then(parse_addr))
        // Served requests have a peer or Cloudflare's header; only tests have neither.
        .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

/// The address and country that visitor analytics records, by `cfg.visitor_source`.
pub fn visitor_origin<'a>(
    headers: &'a [(String, String)],
    peer_ip: Option<&str>,
    cfg: &WorkerConfig,
) -> VisitorOrigin<'a> {
    let peer = || peer_ip.and_then(parse_addr);
    let country = || single_header(headers, "cf-ipcountry");
    match cfg.visitor_source {
        VisitorSource::Auto if cfg.trust_proxy => {
            let forwarded = forwarded_addr(headers);
            // The socket fallback does not count as a match: a visitor can guess the proxy's address.
            let from_cloudflare = forwarded.is_some() && forwarded == cloudflare_addr(headers);
            VisitorOrigin {
                addr: forwarded.or_else(peer),
                country: if from_cloudflare { country() } else { None },
            }
        }
        VisitorSource::Auto | VisitorSource::Direct => VisitorOrigin {
            addr: peer(),
            country: None,
        },
        VisitorSource::Proxy => VisitorOrigin {
            addr: forwarded_addr(headers).or_else(peer),
            country: None,
        },
        VisitorSource::Cloudflare => VisitorOrigin {
            addr: cloudflare_addr(headers),
            country: country(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PEER: Option<&str> = Some("10.0.0.9");

    fn headers(lines: &[(&str, &str)]) -> Vec<(String, String)> {
        lines
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect()
    }

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn audit_13_parse_addr_accepts_only_bare_addresses() {
        for (raw, want) in [
            (" 203.0.113.7\t", "203.0.113.7"),
            ("::ffff:203.0.113.7", "203.0.113.7"),
            ("::FFFF:cb00:7107", "203.0.113.7"),
            ("2001:0DB8:0:0::00ab", "2001:db8::ab"),
        ] {
            assert_eq!(parse_addr(raw), Some(ip(want)), "{raw:?}");
        }
        for raw in [
            "",
            " ",
            "unknown",
            "203.0.113.7:4711",
            "203.0.113.7, 203.0.113.8",
            "203.0.113",
            "203.0.113.07",
            "[2001:db8::1]",
            "[2001:db8::1]:443",
            "fe80::1%eth0",
            "2001:db8::/64",
        ] {
            assert_eq!(parse_addr(raw), None, "{raw:?}");
        }
    }

    #[test]
    fn audit_13_limiter_key_is_the_ipv4_address_or_the_ipv6_64() {
        for (addr, want) in [
            ("203.0.113.7", "203.0.113.7"),
            ("::ffff:203.0.113.7", "203.0.113.7"),
            ("2001:db8:1:2::1", "2001:db8:1:2::/64"),
            ("2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"),
            ("2001:db8:1:3::1", "2001:db8:1:3::/64"),
            ("::1", "::/64"),
        ] {
            assert_eq!(limiter_key(ip(addr)), want, "{addr}");
        }
    }

    #[test]
    fn audit_13_client_addr_reads_only_trusted_headers() {
        let cfg = |trust_proxy, trust_cf_connecting_ip| WorkerConfig {
            trust_proxy,
            trust_cf_connecting_ip,
            ..WorkerConfig::default()
        };
        let both = headers(&[
            ("CF-Connecting-IP", "198.51.100.1"),
            ("X-Forwarded-For", "192.0.2.1, 203.0.113.7"),
        ]);
        for (trust_proxy, trust_cf, want) in [
            (false, false, "10.0.0.9"),
            (true, false, "203.0.113.7"),
            (true, true, "198.51.100.1"),
            (false, true, "198.51.100.1"),
        ] {
            let got = client_addr(&both, PEER, &cfg(trust_proxy, trust_cf));
            assert_eq!(got, ip(want), "{trust_proxy} {trust_cf}");
        }

        let xff = ("x-forwarded-for", "203.0.113.7");
        for unusable in [
            headers(&[xff]),
            headers(&[("cf-connecting-ip", "unknown"), xff]),
            headers(&[("cf-connecting-ip", "198.51.100.1, 198.51.100.1"), xff]),
            headers(&[
                ("cf-connecting-ip", "198.51.100.1"),
                xff,
                ("cf-connecting-ip", "198.51.100.1"),
            ]),
        ] {
            let got = client_addr(&unusable, PEER, &cfg(true, true));
            assert_eq!(got, ip("203.0.113.7"), "{unusable:?}");
        }

        assert!(!WorkerConfig::default().trust_cf_connecting_ip);
        assert_eq!(client_addr(&[], Some("::ffff:10.0.0.9"), &cfg(true, true)), ip("10.0.0.9"));
        assert_eq!(client_addr(&[], None, &cfg(true, true)), ip("127.0.0.1"));
    }

    #[test]
    fn audit_13_forwarded_addr_never_looks_left_of_the_last_entry() {
        for (lines, want) in [
            (&["192.0.2.1,203.0.113.7"][..], Some("203.0.113.7")),
            (&["192.0.2.1", "192.0.2.2, 203.0.113.7"], Some("203.0.113.7")),
            (&["192.0.2.1", ""], None),
            (&["192.0.2.1, "], None),
            (&["192.0.2.1, unknown"], None),
            (&["192.0.2.1, 203.0.113.7:4711"], None),
            (&[], None),
        ] {
            let lines: Vec<_> = lines.iter().map(|v| ("X-Forwarded-For", *v)).collect();
            assert_eq!(forwarded_addr(&headers(&lines)), want.map(ip), "{lines:?}");
        }
    }

    #[test]
    fn audit_13_an_undecodable_line_still_counts_as_a_line() {
        // A transport passes bytes outside UTF-8 on as U+FFFD instead of dropping their line.
        let lossy = String::from_utf8_lossy(b"\xE9, 203.0.113.7").into_owned();
        let sent = headers(&[("x-forwarded-for", "192.0.2.1"), ("x-forwarded-for", &lossy)]);
        assert_eq!(forwarded_addr(&sent), Some(ip("203.0.113.7")));
        let sent = headers(&[("x-forwarded-for", "192.0.2.1"), ("x-forwarded-for", "\u{FFFD}")]);
        assert_eq!(forwarded_addr(&sent), None);
        let sent = headers(&[("cf-ipcountry", "\u{FFFD}"), ("cf-ipcountry", "DE")]);
        assert_eq!(single_header(&sent, "cf-ipcountry"), None);
    }

    #[test]
    fn audit_13_visitor_origin_follows_the_source() {
        let matching = headers(&[
            ("x-forwarded-for", "192.0.2.1, 203.0.113.7"),
            ("cf-connecting-ip", "::ffff:203.0.113.7"),
            ("cf-ipcountry", "DE"),
        ]);
        let guessed_peer = headers(&[("cf-connecting-ip", "10.0.0.9"), ("cf-ipcountry", "DE")]);
        let no_address = headers(&[("cf-ipcountry", "DE")]);
        use VisitorSource::{Auto, Cloudflare, Direct, Proxy};
        for (source, trust_proxy, sent, addr, country) in [
            (Auto, false, &matching, Some("10.0.0.9"), None),
            (Auto, true, &matching, Some("203.0.113.7"), Some("DE")),
            (Auto, true, &guessed_peer, Some("10.0.0.9"), None),
            (Direct, true, &matching, Some("10.0.0.9"), None),
            (Proxy, true, &matching, Some("203.0.113.7"), None),
            (Proxy, true, &guessed_peer, Some("10.0.0.9"), None),
            (Cloudflare, true, &matching, Some("203.0.113.7"), Some("DE")),
            (Cloudflare, true, &no_address, None, Some("DE")),
        ] {
            let cfg = WorkerConfig {
                trust_proxy,
                visitor_source: source,
                ..WorkerConfig::default()
            };
            let want = VisitorOrigin {
                addr: addr.map(ip),
                country,
            };
            assert_eq!(visitor_origin(sent, PEER, &cfg), want, "{source:?} {trust_proxy} {sent:?}");
        }
    }
}

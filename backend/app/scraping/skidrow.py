"""SkidrowReloaded fetch — WordPress REST behind Cloudflare.

Port of fetchSkidrow in src/lib/gameapi/helpers.js: try a cached clearance
cookie, then a direct fetch, and fall back to the CF solver when Cloudflare
blocks (even on a 200 HTML challenge). The circuit breaker from the Node version
is intentionally omitted for now; it is an optimisation, not correctness, and
can be added once the endpoint is wired.
"""

from __future__ import annotations

import re
from datetime import datetime
from urllib.parse import quote_plus, urlparse

from .cf import (
    CookieJar,
    FetchResult,
    has_cloudflare_protection,
    has_fresh_clearance,
    protected_site_headers,
    site_fetch,
    solve_with_fallback,
    _jar,
)

SKIDROW_SESSION = "skidrowreloaded"
_REFERER = "https://www.skidrowreloaded.com/"
_ORIGIN = "https://www.skidrowreloaded.com"


async def fetch_skidrow(url: str, is_page_request: bool = False, solve: bool = True) -> FetchResult | None:
    """`solve=False` returns None instead of calling a CF solver when Cloudflare
    blocks; for REST URLs, whose challenge takes the solvers over a minute while
    the same content as a normal page passes in seconds."""
    jar: CookieJar = _jar(SKIDROW_SESSION)
    user_agent = "GameSearch-API-v2-PageFetch/2.0" if is_page_request else "GameSearch-API-v2/2.0"

    cached = jar if has_fresh_clearance(jar) else None

    try:
        resp = await site_fetch(url, protected_site_headers(user_agent, cached, _REFERER, _ORIGIN))
    except Exception as error:  # noqa: BLE001
        print(f"Skidrow direct fetch failed for {url}: {error}")
        resp = None

    if resp is not None:
        is_cf = has_cloudflare_protection(resp.status, resp.content_type)
        if not is_cf and resp.ok and "text/html" in resp.content_type:
            # A 200 HTML body can still be a CF challenge — inspect it.
            is_cf = has_cloudflare_protection(resp.status, resp.content_type, resp.text)
        if not is_cf and resp.ok:
            return resp
        if is_cf and cached:
            jar.expires_at = 0  # cached clearance rejected; force a re-solve

    if not solve:
        return None

    solved = await solve_with_fallback(url, SKIDROW_SESSION)
    if solved is not None and solved.ok:
        return solved

    # Search paths expect an empty JSON array rather than null on total failure.
    if is_page_request:
        return None
    return FetchResult(status=200, text="[]", content_type="application/json", ok=True)


SKIDROW_WP_POSTS = "https://www.skidrowreloaded.com/wp-json/wp/v2/posts"
SKIDROW_HOME = "https://www.skidrowreloaded.com/"
SKIDROW_NAME = "SkidrowReloaded"

# The theme writes a malformed class attribute (class="post class="post-123 ...""),
# so match the opening only, and not "post-excerpt" / "post-extended".
_LISTING_SPLIT_RE = re.compile(r'<div class="post(?=[\s"])')
_LISTING_TITLE_RE = re.compile(r'<h2[^>]*>\s*<a href="([^"]+)"[^>]*>(.*?)</a>', re.S)
_LISTING_ID_RE = re.compile(r'class="post-(\d+)|#more-(\d+)|[?&]p=(\d+)')
_LISTING_DATE_RE = re.compile(r'Posted\s+([A-Z][a-z]+ \d{1,2}, \d{4})')
_LISTING_IMG_RE = re.compile(r'<img[^>]+src="([^"]+)"')
_LISTING_EXCERPT_RE = re.compile(r'<div class="post-excerpt">(.*?)</div>', re.S)
_PAGE_SHORTLINK_RE = re.compile(r'<link[^>]+rel=["\']shortlink["\'][^>]+href=["\'][^"\']*[?&]p=(\d+)["\']')
_PAGE_CANONICAL_RE = re.compile(r'<link[^>]+rel=["\']canonical["\'][^>]+href="([^"]+)"')
_PAGE_BODY_MARK = '<div class="post-extended'
_PAGE_H2_RE = re.compile(r'<h2>(.*?)</h2>', re.S)
_PAGE_TITLE_RE = re.compile(r'<title>(.*?)</title>', re.S)
_PAGE_POST_IMG_RE = re.compile(r'<img[^>]+class="aligncenter"[^>]+src="([^"]+)"')


def _listing_date(text: str) -> str | None:
    match = _LISTING_DATE_RE.search(text)
    if not match:
        return None
    try:
        return datetime.strptime(match.group(1), "%B %d, %Y").strftime("%Y-%m-%dT00:00:00")
    except ValueError:
        return None


def parse_skidrow_listing(html: str) -> list[dict]:
    """Result cards from a skidrow listing page (search results, home page),
    in the same shape transform_post gives REST posts. Entries without a post
    id are skipped: link fetching needs it."""
    from ..text_utils import decode_basic_html_entities
    from .wordpress import strip_html

    out: list[dict] = []
    seen: set[str] = set()
    for chunk in _LISTING_SPLIT_RE.split(html or "")[1:]:
        title_match = _LISTING_TITLE_RE.search(chunk)
        id_match = _LISTING_ID_RE.search(chunk)
        if not title_match or not id_match:
            continue
        post_id = next(group for group in id_match.groups() if group)
        if post_id in seen:
            continue
        seen.add(post_id)
        link = title_match.group(1)
        excerpt_match = _LISTING_EXCERPT_RE.search(chunk)
        image_match = _LISTING_IMG_RE.search(chunk)
        out.append({
            "id": f"skidrow_{post_id}",
            "originalId": int(post_id),
            "title": decode_basic_html_entities(strip_html(title_match.group(2))) or "No title",
            "excerpt": strip_html(excerpt_match.group(1)) if excerpt_match else "",
            "link": link,
            "date": _listing_date(chunk),
            "slug": urlparse(link).path.strip("/").split("/")[-1],
            "description": "",
            "categories": [],
            "tags": [],
            "downloadLinks": [],
            "source": SKIDROW_NAME,
            "siteType": "skidrow",
            "image": image_match.group(1) if image_match else None,
        })
    return out


async def _listing_pages(url_for_page, limit: int, max_pages: int) -> list[dict]:
    """Listing cards a page at a time (about 9 per page) until `limit`, the
    last page, or `max_pages`."""
    cards: list[dict] = []
    seen: set[str] = set()
    for page in range(1, max_pages + 1):
        html = await _skidrow_page(url_for_page(page))
        new = [card for card in parse_skidrow_listing(html or "") if card["id"] not in seen]
        if not new:
            break
        seen.update(card["id"] for card in new)
        cards.extend(new)
        if len(cards) >= limit or f"/page/{page + 1}/" not in (html or ""):
            break
    return cards[:limit]


async def _skidrow_page(url: str) -> str | None:
    resp = await fetch_skidrow(url, is_page_request=True)
    return resp.text if resp is not None and resp.ok else None


async def search_skidrow(query: str, per_page: int = 50) -> list[dict]:
    """Skidrow WP REST search -> transformed result cards (no per-post link fetch,
    matching the Node search path). Single page for now; pagination can follow."""
    from urllib.parse import urlencode
    from .wordpress import transform_post

    params = urlencode({"search": query, "orderby": "date", "order": "desc", "per_page": per_page})
    posts = await _rest_posts(f"{SKIDROW_WP_POSTS}?{params}")
    if posts is None:
        # Cloudflare is blocking the REST API; the normal search pages pass.
        return await _listing_pages(lambda page: (
            f"{SKIDROW_HOME}?s={quote_plus(query)}" if page == 1
            else f"{SKIDROW_HOME}page/{page}/?s={quote_plus(query)}"
        ), per_page, max_pages=3)
    out = []
    for post in posts:
        if isinstance(post, dict):
            out.append(await transform_post(post, "skidrow", SKIDROW_NAME, fetch_links=False))
    return out


async def _rest_posts(url: str) -> list | None:
    """REST post list, or None when Cloudflare blocks it (no solver: see fetch_skidrow)."""
    resp = await fetch_skidrow(url, is_page_request=False, solve=False)
    if resp is None or not resp.ok:
        return None
    try:
        posts = resp.json()
    except Exception:
        return None
    return posts if isinstance(posts, list) else None


async def fetch_skidrow_recent(per_page: int = 40) -> list[dict]:
    """Recent Skidrow releases (newest first) for the home feed — WP REST ordered
    by date, no search query, links not fetched per-post (fetched on demand).
    Mirrors the Node fetchRecentFromSite(skidrow) path; the Next recent pipeline
    still does the cleanTitle + IGDB/Steam enrichment on top of these."""
    from urllib.parse import urlencode
    from .wordpress import transform_post

    params = urlencode({"orderby": "date", "order": "desc", "per_page": per_page, "page": 1})
    posts = await _rest_posts(f"{SKIDROW_WP_POSTS}?{params}")
    if posts is None:
        # Cloudflare is blocking the REST API: read the home page listing.
        return await _listing_pages(
            lambda page: SKIDROW_HOME if page == 1 else f"{SKIDROW_HOME}page/{page}/",
            per_page, max_pages=5,
        )
    out = []
    for post in posts:
        if isinstance(post, dict):
            out.append(await transform_post(post, "skidrow", SKIDROW_NAME, fetch_links=False))
    return out


async def get_skidrow_post_details(post_id: str) -> dict | None:
    """Single Skidrow post WITH download links (the getPostDetails path)."""
    from .wordpress import transform_post

    resp = await fetch_skidrow(f"{SKIDROW_WP_POSTS}/{post_id}", is_page_request=True, solve=False)
    post = None
    if resp is not None and resp.ok:
        try:
            post = resp.json()
        except Exception:
            post = None
    if isinstance(post, dict):
        return await transform_post(post, "skidrow", SKIDROW_NAME, fetch_links=True)

    # Cloudflare is blocking the REST API: read the post page itself.
    html = await _skidrow_page(f"{SKIDROW_HOME}?p={post_id}")
    if not html:
        return None
    return await post_from_skidrow_page(html, post_id)


async def post_from_skidrow_page(html: str, post_id: str) -> dict | None:
    """The getPostDetails card built from a post's own page."""
    from ..text_utils import decode_basic_html_entities
    from .wordpress import extract_description, extract_download_links, strip_html

    shortlink = _PAGE_SHORTLINK_RE.search(html)
    if not shortlink or shortlink.group(1) != str(post_id):
        return None  # not found, or ?p= landed on some other post
    canonical = _PAGE_CANONICAL_RE.search(html)
    link = canonical.group(1) if canonical else f"{SKIDROW_HOME}?p={post_id}"
    start = html.find(_PAGE_BODY_MARK)
    body = html[start:] if start != -1 else ""
    end = body.find('<div class="comments')
    body = body[:end] if end != -1 else body
    title = ""
    heading = _PAGE_H2_RE.search(body)
    if heading:
        title = decode_basic_html_entities(strip_html(heading.group(1)))
    if not title:
        page_title = _PAGE_TITLE_RE.search(html)
        # "<post title> – Skidrow & Reloaded Games"
        title = decode_basic_html_entities(strip_html(page_title.group(1))).rsplit(" \u2013 ", 1)[0] if page_title else ""
    if not title:
        return None
    image = _PAGE_POST_IMG_RE.search(body)
    description_html = body[heading.end():] if heading else body
    return {
        "id": f"skidrow_{post_id}",
        "originalId": int(post_id),
        "title": title,
        "excerpt": "",
        "link": link,
        "date": _listing_date(body),
        "slug": urlparse(link).path.strip("/").split("/")[-1],
        "description": " ".join(decode_basic_html_entities(extract_description(
            re.sub(r'<div class="meta.*?</div>', "", description_html, count=1, flags=re.S)
        )).split()),
        "categories": [],
        "tags": [],
        "downloadLinks": await extract_download_links(link, "skidrow", page_html=html),
        "source": SKIDROW_NAME,
        "siteType": "skidrow",
        "image": image.group(1) if image else None,
    }

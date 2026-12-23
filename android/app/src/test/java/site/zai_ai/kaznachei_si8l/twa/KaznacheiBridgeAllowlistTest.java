package site.zai_ai.kaznachei_si8l.twa;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * v2.0.0 (хвост v1.8.1): JVM-тест allowlist CBR_RATES_PREFIX в fetchText —
 * РАЗДЕЛЬНЫЕ списки обновлений и авто-курсов ЦБ РФ; прочие домены запрещены.
 * v2.1.2 (P2): + isFetchRedirectAllowed — цели ручных редиректов fetchText
 * по ветке исходного URL (строго https; GitHub releases → только хосты
 * github.com / release-assets.githubusercontent.com / objects.githubusercontent.com,
 * ЦБ РФ → только www.cbr-xml-daily.ru; кросс-ветковые переходы запрещены).
 */
public class KaznacheiBridgeAllowlistTest {

    private static final String GITHUB_CHECKSUMS =
            "https://github.com/sutsko89/1_02/releases/download/v2.1.2/checksums.txt";
    private static final String CBR_DAILY = "https://www.cbr-xml-daily.ru/daily_json.js";

    @Test
    public void cbrRatesPrefix_allowed() {
        assertTrue(KaznacheiBridge.isFetchUrlAllowed("https://www.cbr-xml-daily.ru/daily_json.js"));
        assertTrue(KaznacheiBridge.isFetchUrlAllowed("https://www.cbr-xml-daily.ru/archive/2026/12/22/daily_json.js"));
    }

    @Test
    public void githubReleasesPrefix_allowed() {
        assertTrue(KaznacheiBridge.isFetchUrlAllowed(
                "https://github.com/sutsko89/1_02/releases/download/v2.0.0/checksums.txt"));
    }

    @Test
    public void otherDomains_denied() {
        assertFalse(KaznacheiBridge.isFetchUrlAllowed("https://example.com/checksums.txt"));
        assertFalse(KaznacheiBridge.isFetchUrlAllowed("https://github.com/other/repo/releases/download/v1/checksums.txt"));
        assertFalse(KaznacheiBridge.isFetchUrlAllowed("https://evil-cbr-xml-daily.ru/attacker.js"));
        assertFalse(KaznacheiBridge.isFetchUrlAllowed("http://www.cbr-xml-daily.ru/daily_json.js"));
        assertFalse(KaznacheiBridge.isFetchUrlAllowed(null));
        // похищенный префикс через поддомен — не начинается с allowlist
        assertFalse(KaznacheiBridge.isFetchUrlAllowed("https://www.cbr-xml-daily.ru.evil.ru/x"));
    }

    // ------------------------------------------------------------------
    // v2.1.2 (P2): isFetchRedirectAllowed
    // ------------------------------------------------------------------

    @Test
    public void fetchRedirect_githubBranch_allowedHosts() {
        assertTrue(KaznacheiBridge.isFetchRedirectAllowed(GITHUB_CHECKSUMS,
                "https://release-assets.githubusercontent.com/github-production-release-asset/abc"));
        assertTrue(KaznacheiBridge.isFetchRedirectAllowed(GITHUB_CHECKSUMS,
                "https://objects.githubusercontent.com/xyz"));
        // Хост github.com (тот же, что и исходный) разрешён.
        assertTrue(KaznacheiBridge.isFetchRedirectAllowed(GITHUB_CHECKSUMS, GITHUB_CHECKSUMS));
    }

    @Test
    public void fetchRedirect_cbrBranch_allowedHost() {
        assertTrue(KaznacheiBridge.isFetchRedirectAllowed(CBR_DAILY,
                "https://www.cbr-xml-daily.ru/archive/2026/12/22/daily_json.js"));
    }

    @Test
    public void fetchRedirect_httpTarget_denied() {
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(GITHUB_CHECKSUMS,
                "http://release-assets.githubusercontent.com/x"));
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(CBR_DAILY,
                "http://www.cbr-xml-daily.ru/y"));
    }

    @Test
    public void fetchRedirect_crossBranch_denied() {
        // ЦБ → GitHub и GitHub → ЦБ — запрещено.
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(CBR_DAILY, GITHUB_CHECKSUMS));
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(GITHUB_CHECKSUMS, CBR_DAILY));
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(GITHUB_CHECKSUMS,
                "https://www.cbr-xml-daily.ru/daily_json.js"));
    }

    @Test
    public void fetchRedirect_lookalikeHosts_denied() {
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(GITHUB_CHECKSUMS,
                "https://evil-github.com/checksums.txt"));
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(GITHUB_CHECKSUMS,
                "https://release-assets.githubusercontent.com.evil.com/x"));
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(GITHUB_CHECKSUMS,
                "https://github.com.evil.com/x"));
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(CBR_DAILY,
                "https://www.cbr-xml-daily.ru.evil.ru/x"));
    }

    @Test
    public void fetchRedirect_otherDomains_denied() {
        // WebDAV и Google — в обеих ветках запрет.
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(GITHUB_CHECKSUMS, "https://webdav.yandex.ru/x"));
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(CBR_DAILY, "https://www.googleapis.com/drive/v3/files"));
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(CBR_DAILY,
                "https://github.com/sutsko89/1_02/releases/download/v2.1.2/checksums.txt"));
    }

    @Test
    public void fetchRedirect_nonAllowlistedInitial_denied() {
        // Исходный URL вне обеих веток — редиректы запрещены вовсе.
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed("https://example.com/a", "https://github.com/b"));
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(null, "https://github.com/b"));
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(GITHUB_CHECKSUMS, null));
        assertFalse(KaznacheiBridge.isFetchRedirectAllowed(null, null));
    }
}

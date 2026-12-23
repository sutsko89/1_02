package site.zai_ai.kaznachei_si8l.twa;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * v2.0.0 (хвост v1.8.1): JVM-тест allowlist CBR_RATES_PREFIX в fetchText —
 * РАЗДЕЛЬНЫЕ списки обновлений и авто-курсов ЦБ РФ; прочие домены запрещены.
 */
public class KaznacheiBridgeAllowlistTest {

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
}

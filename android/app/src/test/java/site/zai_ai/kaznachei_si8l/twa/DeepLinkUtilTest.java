package site.zai_ai.kaznachei_si8l.twa;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * v2.0.0 (T4.3.5): белый список type для deep links kaznachei://add?type=...
 * Любые прочие значения (и null) не попадают в WebView.
 */
public class DeepLinkUtilTest {

    @Test
    public void supportedTypes_pass() {
        assertTrue(DeepLinkUtil.isSupportedType("expense"));
        assertTrue(DeepLinkUtil.isSupportedType("income"));
        assertTrue(DeepLinkUtil.isSupportedType("transfer"));
        assertEquals("expense", DeepLinkUtil.normalize("expense"));
    }

    @Test
    public void otherTypes_denied() {
        assertFalse(DeepLinkUtil.isSupportedType("delete"));
        assertFalse(DeepLinkUtil.isSupportedType("eval"));
        assertFalse(DeepLinkUtil.isSupportedType(""));
        assertFalse(DeepLinkUtil.isSupportedType(null));
        assertFalse(DeepLinkUtil.isSupportedType("EXPENSE")); // строго lowercase
        assertNull(DeepLinkUtil.normalize("EXPENSE"));
        assertNull(DeepLinkUtil.normalize(null));
    }
}

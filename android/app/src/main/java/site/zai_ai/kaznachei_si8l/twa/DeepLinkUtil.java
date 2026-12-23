package site.zai_ai.kaznachei_si8l.twa;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/**
 * T4.3 (v2.0.0): deep links kaznachei://add?type=... — БЕЛЫЙ СПИСОК type.
 * Любые прочие значения (и null) отклоняются: в WebView не доставляются,
 * в pending не сохраняются (JVM-тест DeepLinkUtilTest).
 */
public final class DeepLinkUtil {

    private DeepLinkUtil() {
    }

    public static final Set<String> SUPPORTED_TYPES =
            new HashSet<>(Arrays.asList("expense", "income", "transfer"));

    /** Белый список: только expense | income | transfer. */
    public static boolean isSupportedType(String type) {
        return type != null && SUPPORTED_TYPES.contains(type);
    }

    /** Нормализованный type или null (если не из белого списка). */
    public static String normalize(String type) {
        return isSupportedType(type) ? type : null;
    }
}

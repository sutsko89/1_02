package site.zai_ai.kaznachei_si8l.twa;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

/**
 * v2.1.1: WidgetUpdater.formatMinor — целые рубли из минорных единиц.
 * Усечение К НУЛЮ (minor / 100), а не floorDiv: floorDiv(-50, 100) = −1
 * показывал «−1» для остатка −50 копеек (ложный рубль долга).
 */
public class WidgetUpdaterFormatTest {

    @Test
    public void положительные_суммы_с_группировкой() {
        assertEquals("0", WidgetUpdater.formatMinor(0));
        assertEquals("0", WidgetUpdater.formatMinor(99));
        assertEquals("1", WidgetUpdater.formatMinor(100));
        assertEquals("123", WidgetUpdater.formatMinor(12340));
        assertEquals("1\u00A0234", WidgetUpdater.formatMinor(123456));
        assertEquals("12\u00A0345\u00A0678", WidgetUpdater.formatMinor(1234567899));
    }

    @Test
    public void отрицательные_усекаются_к_нулю_без_floorDiv() {
        // Главный регресс v2.1.1: −50 копеек — это «0», а не «−1».
        assertEquals("0", WidgetUpdater.formatMinor(-50));
        assertEquals("0", WidgetUpdater.formatMinor(-99));
        assertEquals("−1", WidgetUpdater.formatMinor(-100));
        assertEquals("−50", WidgetUpdater.formatMinor(-5000));
        assertEquals("−1\u00A0234", WidgetUpdater.formatMinor(-123456));
    }
}

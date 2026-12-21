# Правила для release-сборки (minifyEnabled false — правила оставлены
# на будущее: JS-мост не должен переименовываться при обфускации).
-keepclassmembers class site.zai_ai.kaznachei_si8l.twa.KaznacheiBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class site.zai_ai.kaznachei_si8l.twa.UpdateFileProvider { *; }
-keep class site.zai_ai.kaznachei_si8l.twa.UpdateCompleteReceiver { *; }

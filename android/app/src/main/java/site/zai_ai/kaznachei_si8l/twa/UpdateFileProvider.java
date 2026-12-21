package site.zai_ai.kaznachei_si8l.twa;

import android.content.Context;
import android.net.Uri;
import androidx.core.content.FileProvider;

import java.io.File;

/**
 * T0.2: UpdateFileProvider ограничен ровно одной подпапкой files-path updates/
 * (см. res/xml/file_paths.xml). Никаких root-path: наружу отдаётся только
 * files/updates/kaznachei-update.apk.
 */
public class UpdateFileProvider extends FileProvider {

    public UpdateFileProvider() {
        super();
    }

    /** Content-URI для проверенного APK из files/updates/. */
    public static Uri uriFor(Context context, File apkFile) {
        return getUriForFile(context,
                context.getPackageName() + ".update", apkFile);
    }
}

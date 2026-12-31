package com.watchpair.cast;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

public class MainActivity extends Activity {
    private static final int ASK_PERMISSIONS = 1, ASK_CAPTURE = 2;
    private EditText server, code;
    private TextView status;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            status.setText(CastService.status);
            handler.postDelayed(this, 500);
        }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        SharedPreferences prefs = getPreferences(MODE_PRIVATE);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (24 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad * 2, pad, pad);

        TextView title = new TextView(this);
        title.setText("Watchpair Cast");
        title.setTextSize(26);
        box.addView(title);

        server = new EditText(this);
        server.setHint("Website address, e.g. https://name.onrender.com");
        server.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        server.setText(prefs.getString("server", ""));
        box.addView(server);

        code = new EditText(this);
        code.setHint("9-digit code from the website");
        code.setInputType(InputType.TYPE_CLASS_PHONE);
        box.addView(code);

        Button start = new Button(this);
        start.setText("Start sharing");
        start.setOnClickListener(v -> begin());
        box.addView(start);

        Button stop = new Button(this);
        stop.setText("Stop");
        stop.setOnClickListener(v -> stopService(new Intent(this, CastService.class)));
        box.addView(stop);

        status = new TextView(this);
        status.setTextSize(16);
        box.addView(status);
        setContentView(box);
    }

    @Override protected void onResume() { super.onResume(); handler.post(refresh); }
    @Override protected void onPause() { super.onPause(); handler.removeCallbacks(refresh); }

    private String digits() { return code.getText().toString().replaceAll("\\D", ""); }

    private String address() {
        String s = server.getText().toString().trim().replaceAll("/+$", "");
        s = s.replaceFirst("(?i)^https?://", "");
        return s.isEmpty() ? "" : "https://" + s;
    }

    private void begin() {
        if (address().isEmpty() || digits().length() != 9) {
            CastService.status = "Enter the website address and the 9-digit code.";
            return;
        }
        getPreferences(MODE_PRIVATE).edit().putString("server", address()).apply();
        String[] wanted = Build.VERSION.SDK_INT >= 33
                ? new String[]{Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS}
                : new String[]{Manifest.permission.RECORD_AUDIO};
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(wanted, ASK_PERMISSIONS);
        } else {
            askCapture();
        }
    }

    private void askCapture() {
        MediaProjectionManager m = getSystemService(MediaProjectionManager.class);
        startActivityForResult(m.createScreenCaptureIntent(), ASK_CAPTURE);
    }

    @Override public void onRequestPermissionsResult(int request, String[] names, int[] results) {
        if (request == ASK_PERMISSIONS) askCapture(); // video still works if audio is refused
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        if (request != ASK_CAPTURE) return;
        if (result != RESULT_OK || data == null) {
            CastService.status = "Screen sharing was not allowed.";
            return;
        }
        startForegroundService(new Intent(this, CastService.class)
                .putExtra("server", address())
                .putExtra("code", digits())
                .putExtra("result", result)
                .putExtra("data", data));
    }
}

package com.watchpair.cast;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.view.Display;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

public class CastService extends Service {
    static volatile String status = "Not sharing.";
    private static final long MAX_QUEUE = 600_000;

    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private HandlerThread thread;
    private Handler worker;
    private WebSocket socket;
    private AudioRecord recorder;
    private volatile boolean running;
    private long lastFrame;

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || "stop".equals(intent.getAction())) { stopSelf(); return START_NOT_STICKY; }
        if (running) return START_NOT_STICKY;

        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("cast", "Screen sharing", NotificationManager.IMPORTANCE_LOW));
        PendingIntent stop = PendingIntent.getService(this, 0,
                new Intent(this, CastService.class).setAction("stop"), PendingIntent.FLAG_IMMUTABLE);
        Notification note = new Notification.Builder(this, "cast")
                .setSmallIcon(android.R.drawable.ic_menu_share)
                .setContentTitle("Sharing your screen")
                .setContentText("Tap to stop")
                .setContentIntent(stop)
                .build();
        startForeground(1, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);

        running = true;
        status = "Connecting... (a free server can take a minute to wake up)";
        thread = new HandlerThread("frames");
        thread.start();
        worker = new Handler(thread.getLooper());

        MediaProjectionManager m = getSystemService(MediaProjectionManager.class);
        projection = m.getMediaProjection(intent.getIntExtra("result", 0),
                (Intent) intent.getParcelableExtra("data"));
        projection.registerCallback(new MediaProjection.Callback() {
            @Override public void onStop() { stopSelf(); }
        }, worker);

        connect(intent.getStringExtra("server"), intent.getStringExtra("code"));
        return START_NOT_STICKY;
    }

    private void connect(String server, String code) {
        OkHttpClient client = new OkHttpClient.Builder()
                .connectTimeout(90, TimeUnit.SECONDS)
                .readTimeout(90, TimeUnit.SECONDS)
                .pingInterval(20, TimeUnit.SECONDS)
                .build();
        Request request = new Request.Builder().url(server + "/ws?role=cast&code=" + code).build();
        socket = client.newWebSocket(request, new WebSocketListener() {
            @Override public void onOpen(WebSocket ws, Response response) {
                worker.post(() -> { if (running) startCapture(); });
            }
            @Override public void onClosing(WebSocket ws, int reasonCode, String reason) {
                ws.close(1000, null);
                end(reason.isEmpty() ? "Disconnected." : reason);
            }
            @Override public void onFailure(WebSocket ws, Throwable t, Response response) {
                end("Connection failed: " + t.getMessage());
            }
        });
    }

    private void end(String message) {
        if (!running) return;
        status = message;
        stopSelf();
    }

    // Returns {width, height, dpi} with the short side scaled to 540 pixels.
    private int[] size() {
        DisplayMetrics dm = new DisplayMetrics();
        getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(dm);
        float scale = Math.min(1f, 540f / Math.min(dm.widthPixels, dm.heightPixels));
        return new int[]{((int) (dm.widthPixels * scale)) & ~1, ((int) (dm.heightPixels * scale)) & ~1,
                dm.densityDpi};
    }

    private ImageReader newReader(int w, int h) {
        ImageReader r = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2);
        r.setOnImageAvailableListener(this::sendFrame, worker);
        return r;
    }

    private void startCapture() {
        int[] s = size();
        reader = newReader(s[0], s[1]);
        display = projection.createVirtualDisplay("watchpair", s[0], s[1], s[2],
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, reader.getSurface(), null, worker);
        status = "Sharing. Now open the app you want to show.";
        startAudio();
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        if (worker == null) return;
        worker.post(() -> {
            if (!running || display == null) return;
            int[] s = size();
            if (s[0] == reader.getWidth() && s[1] == reader.getHeight()) return;
            ImageReader old = reader;
            reader = newReader(s[0], s[1]);
            display.resize(s[0], s[1], s[2]);
            display.setSurface(reader.getSurface());
            old.close();
        });
    }

    private void sendFrame(ImageReader r) {
        try (Image image = r.acquireLatestImage()) {
            if (image == null) return;
            long now = SystemClock.elapsedRealtime();
            if (now - lastFrame < 100 || socket.queueSize() > MAX_QUEUE) return; // about 10 frames a second
            lastFrame = now;
            Image.Plane plane = image.getPlanes()[0];
            int w = image.getWidth(), h = image.getHeight();
            int padded = plane.getRowStride() / plane.getPixelStride();
            Bitmap full = Bitmap.createBitmap(padded, h, Bitmap.Config.ARGB_8888);
            full.copyPixelsFromBuffer(plane.getBuffer());
            Bitmap frame = Bitmap.createBitmap(full, 0, 0, w, h);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            out.write(1); // 1 = picture
            frame.compress(Bitmap.CompressFormat.JPEG, 55, out);
            socket.send(ByteString.of(ByteBuffer.wrap(out.toByteArray())));
            if (frame != full) frame.recycle();
            full.recycle();
        }
    }

    private void startAudio() {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return;
        AudioPlaybackCaptureConfiguration capture = new AudioPlaybackCaptureConfiguration.Builder(projection)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                .build();
        recorder = new AudioRecord.Builder()
                .setAudioPlaybackCaptureConfig(capture)
                .setAudioFormat(new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(32000)
                        .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                        .build())
                .setBufferSizeInBytes(32000)
                .build();
        recorder.startRecording();
        final AudioRecord mine = recorder;
        new Thread(() -> {
            byte[] chunk = new byte[1 + 2560]; // 40 ms
            chunk[0] = 2; // 2 = sound
            while (running) {
                int n = mine.read(chunk, 1, 2560);
                if (n < 0) break;
                if (n == 2560 && socket.queueSize() < MAX_QUEUE) {
                    socket.send(ByteString.of(ByteBuffer.wrap(chunk)));
                }
            }
            mine.release();
        }).start();
    }

    @Override public void onDestroy() {
        running = false;
        if (status.startsWith("Sharing") || status.startsWith("Connecting")) status = "Stopped.";
        if (socket != null) socket.close(1000, null);
        if (recorder != null) {
            try { recorder.stop(); } catch (IllegalStateException ignored) { }
        }
        if (display != null) display.release();
        if (projection != null) projection.stop();
        if (thread != null) thread.quitSafely();
        super.onDestroy();
    }
}

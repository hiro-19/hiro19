# APK signature verifier

The Java adapter uses the public `ApkVerifier` API from Android Open Source Project apksig, Apache License 2.0.

- Source: https://android.googlesource.com/platform/tools/apksig/
- License: https://android.googlesource.com/platform/tools/apksig/+/refs/heads/main/LICENSE
- Artifact: Google Maven `com.android.tools.build:apksig:8.7.3`
- URL: https://dl.google.com/dl/android/maven2/com/android/tools/build/apksig/8.7.3/apksig-8.7.3.jar
- SHA-256: `c070ed1394629d74641aa0906f60b2ffa1ee77e6366a1f93437f59717b1aeb89`

The JAR is installed in the application data directory by `install-verifier.mjs`; it is not vendored into this repository. JDK 17+ is required by the source adapter. Alternatively configure a compatible Android SDK `apksigner`.

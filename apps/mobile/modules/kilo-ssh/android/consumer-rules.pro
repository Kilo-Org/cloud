# JNA references desktop java.awt.Component in Native.getWindowHandle0, which
# does not exist on Android; silence R8 missing-class failures and preserve
# JNA / UniFFI direct-mapped native bindings under release minification.
-dontwarn java.awt.**
-keep class com.sun.jna.** { *; }
-keep class * implements com.sun.jna.** { *; }
-keep class ai.kilo.reactnativessh.uniffi.** { *; }

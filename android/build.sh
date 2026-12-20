#!/usr/bin/env bash
# Builds android/build/awic.apk without Gradle: aapt2 -> javac -> d8 -> zipalign -> apksigner.
# Needs: JDK 17+, curl, and the Android SDK (build-tools 35.0.0, platforms;android-35).
#   ANDROID_SDK  default: $HOME/android-sdk      JAVA_HOME  default: from PATH
# Server details for the built-in SSH tunnel come from android/local.env (git-ignored; see local.env.example).
# Without it the app asks for the server address on first launch.
# The signing key is made once in android/.keystore/ (git-ignored). Keep it: an update only installs
# over the old app when it is signed with the same key.
set -euo pipefail
cd "$(dirname "$0")"

SDK="${ANDROID_SDK:-$HOME/android-sdk}"
BT="$SDK/build-tools/35.0.0"
JAR="$SDK/platforms/android-35/android.jar"
VERSION_CODE="${VERSION_CODE:-1}"
VERSION_NAME="${VERSION_NAME:-1.0}"
JBIN="${JAVA_HOME:+$JAVA_HOME/bin/}"
EXE=""; [ -f "$BT/aapt2.exe" ] && EXE=".exe"
BAT=""; [ -f "$BT/d8.bat" ] && BAT=".bat"
win() { if command -v cygpath >/dev/null; then cygpath -w "$1"; else echo "$1"; fi; }
SEP=":"; command -v cygpath >/dev/null && SEP=";"

# JSch (SSH library), pinned and checked
JSCH_V=2.28.9
JSCH_SHA256=c474d2eaebc8b7d9ff019d9bec37ede5d8d9a102ceae5fcec39b79cee0402c98
JSCH=libs/jsch-$JSCH_V.jar

[ -f "$JAR" ] || { echo "android.jar not found at $JAR (set ANDROID_SDK)"; exit 1; }
rm -rf build && mkdir -p build/gen build/classes build/dex build/assets build/lib

echo "1/7 libraries"
if [ ! -f "$JSCH" ]; then
  mkdir -p libs
  curl -fsSL -o "$JSCH.part" "https://repo1.maven.org/maven2/com/github/mwiede/jsch/$JSCH_V/jsch-$JSCH_V.jar"
  mv "$JSCH.part" "$JSCH"
fi
echo "$JSCH_SHA256  $JSCH" | sha256sum -c --quiet - || { echo "jsch checksum mismatch: delete $JSCH and retry"; exit 1; }
# Android only reads the Java 8 classes; drop the newer-Java copies under META-INF/versions
(cd build/lib && "${JBIN}jar" xf "../../$JSCH" && rm -rf META-INF)

echo "2/7 settings"
cp -r assets/. build/assets/
if [ -f local.env ]; then
  # shellcheck disable=SC1091
  . ./local.env
  FPS=""
  for f in ${AWIC_HOST_FINGERPRINTS:-}; do FPS="$FPS${FPS:+,}\"$f\""; done
  printf '{"host":"%s","port":%s,"user":"%s","remotePort":%s,"fingerprints":[%s]}\n' \
    "${AWIC_HOST:?set AWIC_HOST in local.env}" "${AWIC_SSH_PORT:-443}" "${AWIC_USER:-ubuntu}" "${AWIC_REMOTE_PORT:-3000}" "$FPS" \
    > build/assets/defaults.json
  echo "   server ${AWIC_HOST}:${AWIC_SSH_PORT:-443}, $(echo ${AWIC_HOST_FINGERPRINTS:-} | wc -w) pinned fingerprint(s)"
else
  echo "   no local.env: the app will ask for the server address"
fi

echo "3/7 resources"
"$BT/aapt2$EXE" compile --dir res -o build/res.zip
"$BT/aapt2$EXE" link -o build/unsigned.apk -I "$JAR" --manifest AndroidManifest.xml -A build/assets \
  --java build/gen --min-sdk-version 26 --target-sdk-version 35 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" build/res.zip

echo "4/7 java"
# lambdas need the stub LambdaMetafactory from build-tools next to android.jar
BOOT="$(win "$JAR")$SEP$(win "$BT/core-lambda-stubs.jar")"
"${JBIN}javac" -source 8 -target 8 -bootclasspath "$BOOT" -cp "$(win "$JSCH")" -Xlint:-options -encoding UTF-8 -d build/classes \
  $(find build/gen src -name '*.java')

echo "5/7 dex"
# JSch's optional extras (BouncyCastle, JNA, logging bridges) are not shipped: d8 notes them as missing, which is fine
find build/classes build/lib -name '*.class' > build/classes.txt
"$BT/d8$BAT" --release --min-api 26 --lib "$JAR" --output build/dex @build/classes.txt 2>build/d8.log || { cat build/d8.log; exit 1; }
W=$(grep -c "Warning" build/d8.log || true); [ "$W" -gt 0 ] && echo "   d8: $W warning(s) about optional classes (see android/build/d8.log)" || true

echo "6/7 package"
(cd build/dex && "$BT/aapt$EXE" add ../unsigned.apk classes.dex >/dev/null)
"$BT/zipalign$EXE" -p -f 4 build/unsigned.apk build/aligned.apk

KS=.keystore/awic.jks
if [ ! -f "$KS" ]; then
  mkdir -p .keystore
  head -c 24 /dev/urandom | base64 | tr -d '/+=' > .keystore/password.txt
  "${JBIN}keytool" -genkeypair -keystore "$KS" -storepass "$(cat .keystore/password.txt)" -alias awic \
    -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=AWIC remote" >/dev/null 2>&1
  echo "   made a new signing key in android/$KS (keep it, with password.txt)"
fi

echo "7/7 sign"
"$BT/apksigner$BAT" sign --ks "$KS" --ks-pass "file:.keystore/password.txt" --ks-key-alias awic \
  --out build/awic.apk build/aligned.apk
"$BT/apksigner$BAT" verify build/awic.apk
ls -l build/awic.apk | awk '{print "done: android/build/awic.apk (" $5 " bytes)"}'

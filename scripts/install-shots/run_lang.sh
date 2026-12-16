#!/bin/zsh
# full shoot for one language: raw shots saved as $S/raw-<L>-sN.png (window region, 2x)
S=${WORK:-/tmp/vco-install-shots}
L=$1; SH=$S/shoot.sh
cap() { osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $(cat $S/chrome-$L.pid)) to true"; $S/move 1300 900; sleep 0.8; screencapture -x -R60,60,1100,750 $S/raw-$L-$1.png; }
$SH kill $L 2>/dev/null; sleep 1
$SH launch $L >/dev/null
$SH key $L 'keystroke "n" using command down'
$SH nav $L "http://127.0.0.1:8710/install"; sleep 1
$SH key $L 'key code 53'
$S/move 1300 900
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir=$S/chrome-$L "http://127.0.0.1:8710/api/v1/extension/files/vco-extension-0.2.0.zip" >/dev/null 2>&1; sleep 1.5
screencapture -x -R60,60,1100,750 $S/raw-$L-s1.png
$SH key $L 'key code 53'; sleep 0.5
$SH paste $L "chrome://extensions"
cap s3
$S/click 1134 175; sleep 1.2
$SH key $L 'key code 53'; sleep 0.3
cap s45
rm -rf $S/vco-ext-$L && mkdir $S/vco-ext-$L && unzip -q $S/dl-$L/vco-extension-0.2.0.zip -d $S/vco-ext-$L
$S/click 110 231; sleep 2
pbpaste > $S/clip.bak; printf '%s' "$S/vco-ext-$L" | pbcopy
osascript -e 'tell application "System Events" to keystroke "g" using {command down, shift down}' -e 'delay 0.8' -e 'tell application "System Events" to keystroke "a" using command down' -e 'tell application "System Events" to keystroke "v" using command down' -e 'delay 0.6' -e 'tell application "System Events" to key code 36' -e 'delay 1.2' -e 'tell application "System Events" to key code 36'
sleep 3; pbcopy < $S/clip.bak
# close the window the extension opened (front), back to main window
$SH key $L 'keystroke "w" using {command down, shift down}'; sleep 1
$SH nav $L "http://127.0.0.1:8710/install"; sleep 1.5
$SH key $L 'key code 53'
cap s6pre
$S/click 1010 123; sleep 1.2
cap s6

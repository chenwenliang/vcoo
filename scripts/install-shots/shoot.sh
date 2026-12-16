#!/bin/zsh
# usage: shoot.sh launch <lang> | key <lang> <applescript-keystroke-stmt> | shot <lang> <name> | click <lang> x y | kill <lang>
S=${WORK:-/tmp/vco-install-shots}
cmd=$1; L=$2
P=$S/chrome-$L; PIDF=$S/chrome-$L.pid
case $L in zh) AL='(zh-Hans)'; LC=zh_CN;; en) AL='(en-US)'; LC=en_US;; ja) AL='(ja)'; LC=ja_JP;; esac
focus() { osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $(cat $PIDF)) to true"; sleep 0.4; }
case $cmd in
nav) "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir=$P "$3" >/dev/null 2>&1; sleep 2.5 ;;
launch)
  rm -rf $P $S/dl-$L; mkdir -p $P/Default $S/dl-$L
  echo "{\"download\":{\"default_directory\":\"$S/dl-$L\",\"prompt_for_download\":false},\"browser\":{\"has_seen_welcome_page\":true}}" > $P/Default/Preferences
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir=$P --no-first-run --no-default-browser-check --disable-sync --disable-features=Translate --window-size=1100,750 --window-position=60,60 -AppleLanguages "$AL" -AppleLocale $LC >/dev/null 2>&1 &
  echo $! > $PIDF; sleep 4; focus
  # close extra tabs created by the -Apple* args, leave one
  for i in 1 2 3; do osascript -e 'tell application "System Events" to keystroke "w" using command down'; sleep 0.3; done
  osascript -e 'tell application "System Events" to tell (first process whose unix id is '$(cat $PIDF)') to count windows' ;;
key) focus; osascript -e "tell application \"System Events\" to $3"; sleep 0.8 ;;
shot) focus; screencapture -x -R60,60,1100,750 $S/$L-$3.png; echo $S/$L-$3.png ;;
click) focus; osascript -e "tell application \"System Events\" to click at {$3, $4}"; sleep 1 ;;
kill) kill $(cat $PIDF) ;;
esac
if [ "$cmd" = paste ]; then
  pbpaste > $S/clip.bak 2>/dev/null; printf '%s' "$3" | pbcopy; focus
  osascript -e 'tell application "System Events" to keystroke "l" using command down' -e 'delay 0.3' -e 'tell application "System Events" to keystroke "v" using command down' -e 'delay 0.3' -e 'tell application "System Events" to key code 36'
  sleep 2; pbcopy < $S/clip.bak
fi

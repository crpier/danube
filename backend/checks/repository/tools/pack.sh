set -eu
printf '\000\377' > "$DANUBE_ARTIFACT"
cat src/message.txt >> "$DANUBE_ARTIFACT"

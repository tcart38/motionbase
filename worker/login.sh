#!/bin/sh
# Signs the worker in from the container's console, instead of Settings → AI: login [codex|claude|gemini]
case "${1:-${WORKER_AI:-codex}}" in
  codex) exec codex login --device-auth ;;
  claude) exec claude auth login ;;
  gemini) echo "Choose a sign-in, follow the link, then leave with /quit."; NO_BROWSER=true exec gemini ;;
  *) echo "WORKER_AI=$WORKER_AI signs in with its own settings." ;;
esac

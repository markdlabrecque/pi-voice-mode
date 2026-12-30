# Voice

A call button beside Send, on the new-session screen too (it sends a first message, then the call starts). While it is on, what you say is sent to the session as your message, and the agent's new
answers are read aloud. Say "stop" to stop the speech; anything else said while it speaks is ignored. The agent's work goes on and your words steer it.

## Install

```sh
pi-roam plugin install git:github.com/markdlabrecque/pi-voice-mode
```

Or use **Add plugin** on the Plugins page.

## Speech service

Speech runs on [sts-server](https://github.com/earendil-works/sts-server) on the Pi's machine. The plugin reads
`~/.local/share/sts-server/.env`: `VOICE_TOKEN`, and `STS_URL` if it isn't at `ws://127.0.0.1:8011`.

```sh
git clone https://github.com/earendil-works/sts-server ~/.local/share/sts-server && cd ~/.local/share/sts-server
# Two fixes its Dockerfile needed to build and start (December 2026); skip once fixed upstream.
sed -i 's|pocket-tts==3.3.0 --extra|pocket-tts==3.3.0 "tokenizers<1" --extra|' Dockerfile
sed -i 's|\(/tmp/sherpa-onnx[^ ]*\)/\*\.onnx |\1/*.onnx \1/*.weights |' Dockerfile
docker build -t sts-server .
(umask 077; echo "VOICE_TOKEN=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" > .env)
docker run -d --name sts-server --restart unless-stopped --env-file .env -p 127.0.0.1:8011:8000 sts-server
```

Add `VOICE_DEFAULT_ENGINE` and `VOICE_DEFAULT` to `.env` for another voice (`kokoro` and `af_heart`, say), then
recreate the container.

- The browser gives the microphone only over HTTPS or on localhost.
- The call ends when you leave the session, and needs the page on screen.
- Every call's first message carries a short request for spoken-style answers.
- Use headphones if the agent hears itself.

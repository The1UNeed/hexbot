"""Hexbot's MLX voice worker: one model in memory on the Mac's GPU.

The daemon starts it as `python voice_mlx.py SPEC` and talks to it over
standard input and output, one line of JSON each way, exactly as it talks to
`hexbot voice-worker`. It opens no port and reads models only from the folder
the daemon downloaded and verified; it never fetches anything.
"""

import base64
import json
import os
import sys


def main() -> None:
    spec = json.loads(sys.argv[1])
    # The protocol keeps the real standard output; anything the libraries
    # print goes to stderr.
    out = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)
    os.environ["HF_HUB_OFFLINE"] = "1"
    try:
        transcribe = load(spec)
        # A first run compiles the model's kernels, so the first recording
        # is as quick as the rest.
        transcribe(silence())
    except Exception as error:  # noqa: BLE001 - reported to the daemon
        out.write(json.dumps({"error": f"The model could not be loaded. {error}"}) + "\n")
        sys.exit(1)
    out.write(json.dumps({"ready": True}) + "\n")
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            audio = pcm(json.loads(line)["pcm"])
            answer = {"text": transcribe(audio).strip() if len(audio) else ""}
        except Exception as error:  # noqa: BLE001 - reported to the daemon
            answer = {"error": f"The voice engine could not transcribe this. {error}"}
        out.write(json.dumps(answer) + "\n")


def silence():
    import numpy as np

    return np.zeros(16000, dtype=np.float32)


def pcm(encoded: str):
    import numpy as np

    raw = base64.b64decode(encoded)
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0


def load(spec: dict):
    folder = spec["folder"]
    if spec["kind"] == "parakeet":
        import mlx.core as mx
        from parakeet_mlx import from_pretrained
        from parakeet_mlx.audio import get_logmel

        model = from_pretrained(folder)

        def parakeet(audio) -> str:
            mel = get_logmel(mx.array(audio), model.preprocessor_config)
            return model.generate(mel)[0].text

        return parakeet
    if spec["kind"] == "whisper":
        import mlx_whisper

        def whisper(audio) -> str:
            # The model stays loaded between calls (mlx_whisper keeps it).
            result = mlx_whisper.transcribe(
                audio,
                path_or_hf_repo=folder,
                verbose=None,
                temperature=0.0,
                condition_on_previous_text=False,
            )
            return result["text"]

        return whisper
    raise ValueError("unknown model type")


if __name__ == "__main__":
    main()

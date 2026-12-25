# Dictation benchmark (Linux, NVIDIA)

Compares the two servers that Dictation can use, whisper.cpp and vLLM, on
public speech: 150 clips of LibriSpeech test-clean (English), 150 of FLEURS
(Mandarin, with some English names in it), and 5 minutes of English in one
clip. It asks as Lyrica does, and gives the error rate and the time per clip.

Run the servers one after the other, with nothing else on the GPU. Replace
`$MODELS` with the models folder and `$GPU` with the GPU's index. The two
models are the starters' (host/README.md, "Voice and dictation starters").

1. Start one server. If Docker gets its GPUs through CDI, as on NixOS, write
   `--device nvidia.com/gpu=all` (vLLM: `--device "nvidia.com/gpu=$GPU"`) in
   place of `--gpus …`.

   ```sh
   # whisper.cpp, as whispercpp/gate.sh runs it ($WHISPER_IMAGE is in host/.env, or prebuilt_image whispercpp)
   docker run --rm --name dictation --gpus all -p 127.0.0.1:8080:8080 -v "$MODELS:/models:ro" \
     --log-driver none --entrypoint /whisper/whisper-server "$WHISPER_IMAGE" \
     --host 0.0.0.0 --port 8080 --inference-path /v1/audio/transcriptions --flash-attn \
     -m /models/lyrica/huggingface/ggerganov/whisper.cpp/ggml-large-v3-turbo-q8_0.bin --device "$GPU" --language auto

   # vLLM, as vllm/supervisor.py runs it
   docker run --rm --name dictation --gpus "device=$GPU" -p 127.0.0.1:8080:8080 -v "$MODELS:/models:ro" \
     --log-driver none --shm-size 2g --entrypoint vllm lyrica-host-vllm:cuda \
     serve /models/lyrica/huggingface/openai/whisper-large-v3-turbo --served-model-name whisper \
     --host 0.0.0.0 --port 8080 --gpu-memory-utilization 0.15 --load-format safetensors
   ```

2. Note the GPU memory that it uses (`nvidia-smi`), then run the benchmark
   in this folder. The speech is a download of approximately 0.9 GB, kept
   in `data/`.

   ```sh
   docker run --rm --network host -v "$PWD:/bench" -w /bench python:3.12-slim sh -c \
     'pip -q install soundfile==0.14.0 numpy jiwer==4.0.0 whisper-normalizer==1.1.1 opencc-python-reimplemented==0.1.7 &&
      python bench.py --url http://127.0.0.1:8080 --model whisper --label "whisper.cpp q8_0"'
   ```

3. Stop the server (`docker stop dictation`) and do the same for the other.
   Then delete `data/`.

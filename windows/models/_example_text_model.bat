rem ---------------------------------------------------------------------------
rem EXAMPLE (ignored by discovery — files starting with "_" are skipped).
rem A plain text model with a large context. Copy to "<model-id>.bat", fix
rem paths, give it a unique --alias. See _template.bat for the full flag
rem reference.
rem ---------------------------------------------------------------------------
set ROOT=C:\AI\models

.\llama-b12500-bin-win-cuda-13.5-x64\llama-server.exe ^
--model "%ROOT%\Your-Text-Model\your-text-model.gguf" ^
--host 192.168.1.10 ^
--port 8080 ^
--ctx-size 65536 ^
--n-predict 8192 ^
--alias Your-Text-Alias

rem ---------------------------------------------------------------------------
rem EXAMPLE (ignored by discovery — files starting with "_" are skipped).
rem A vision model: note --mmproj (marks the config as vision in /models) and
rem a large context. Copy to "<model-id>.bat", fix paths, give it a unique
rem --alias. See _template.bat for the full flag reference.
rem ---------------------------------------------------------------------------
set ROOT=C:\AI\models

.\llama-b12500-bin-win-cuda-13.5-x64\llama-server.exe ^
--model "%ROOT%\Your-Vision-Model\your-vision-model.gguf" ^
--mmproj "%ROOT%\Your-Vision-Model\mmproj-model-f16.gguf" ^
--host 192.168.1.10 ^
--port 8080 ^
--ctx-size 32768 ^
--n-predict 4096 ^
--alias Your-Vision-Alias

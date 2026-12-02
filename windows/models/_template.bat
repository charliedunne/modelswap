rem ---------------------------------------------------------------------------
rem ModelSwap launcher template — copy to "<model-id>.bat" and edit.
rem
rem  * The filename without ".bat" becomes the OpenCode model id.
rem  * Files starting with "_" are ignored by the control service (this file).
rem  * All paths are relative to this folder (the service's models_dir); the
rem    service runs each bat with that folder as its working directory.
rem  * --host MUST be 0.0.0.0: the service probes 127.0.0.1:8080 for readiness,
rem    and a specifically-bound IP is not reachable over loopback on Windows.
rem  * Run llama-server.exe in the foreground (no "start") — the service stops
rem    a model by killing this process tree.
rem  * Parsed flags: --alias (unique display name + exact swap verification),
rem    --ctx-size/-c (context limit), --n-predict (output limit, default 8192),
rem    --mmproj (marks the model as vision).
rem ---------------------------------------------------------------------------
.\llama-b12500-bin-win-cuda-13.5-x64\llama-server.exe ^
--model "_models\YourModel\your-model.gguf" ^
--host 0.0.0.0 ^
--port 8080 ^
--ctx-size 32768 ^
--n-predict 8192 ^
--alias Your-Unique-Alias

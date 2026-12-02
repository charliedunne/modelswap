rem ---------------------------------------------------------------------------
rem ModelSwap launcher template — copy to "<model-id>.bat" and edit.
rem
rem  * The filename without ".bat" becomes the OpenCode model id.
rem  * Files starting with "_" are ignored by the control service (this file).
rem  * All paths are relative to this folder (the service's models_dir); the
rem    service runs each bat with that folder as its working directory.
rem  * --host: bind to this box's LAN IP (e.g. 192.168.1.10). Do NOT use
rem    0.0.0.0 — that would expose the unauthenticated API on every interface.
rem    The control service probes health via the same IP (see health_url in
rem    config.json), so binding to a specific IP is safe and correct.
rem  * Run llama-server.exe in the foreground (no "start") — the service stops
rem    a model by killing this process tree.
rem  * Parsed flags: --alias (unique display name + exact swap verification),
rem    --ctx-size/-c (context limit), --n-predict (output limit, default 8192),
rem    --mmproj (marks the model as vision).
rem  * Use --log-file to write llama-server output to a log file — the control
rem    service parses it for GPU layer offload info. The path should match
rem    the "log_path" in config.json (relative to the service directory).
rem ---------------------------------------------------------------------------
.\llama-b12500-bin-win-cuda-13.5-x64\llama-server.exe ^
--model "_models\YourModel\your-model.gguf" ^
--host 192.168.1.10 ^
--port 8080 ^
--ctx-size 32768 ^
--n-predict 8192 ^
--alias Your-Unique-Alias ^
--log-file ..\llama-server.log

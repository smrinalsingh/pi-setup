# Files touched by tools in Pi Remote

With a hub that supports `tool_files`, successful built-in `read`, `write` and `edit` calls can add
file links to the transcript and the Files sheet. The sheet covers the whole current branch, even
when older transcript rows have been cut. It also includes `send_file` copies when the private file
store is available, even if the hub does not support sent copies in transcript rows. Rewinding,
forking or navigating replaces the sheet along with the transcript.

A path link opens the **current whole file** on the machine running the session, not a copy of the
file as it was when the tool ran. A deleted file is gone, and a moved session opens paths on its new
machine. Links don't follow the read tool's rare spelling fallbacks for curly quotes or decomposed
Unicode. Read-image links instead serve the image pi saved for the model, after any resizing.

For calls observed in the running process, the agent knows which implementation ran and uses the
arguments pi executed after any tool-call hooks. Pi does not save tool source or rewritten
arguments. For saved history, the agent assumes the currently registered implementation and uses
the saved arguments. An old call made by an override of `read`, `write` or `edit`, or redirected by a
hook in an earlier process, can therefore link the wrong file. This setup does not override those
tools.

Path downloads detect changes visible in file metadata (device, inode, size, mtime and ctime). A
write through a shared memory mapping that leaves mtime and ctime unchanged can go undetected; a
download can then contain mixed bytes. Copy-free reading cannot provide stronger consistency.

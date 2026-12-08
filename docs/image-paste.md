# Image paste

In pi's terminal prompt, paste a local image path, a copied image file or clipboard pixels to insert
`[Image 1]` at the live cursor when the paste finishes. Several images become `[Image 1] [Image 2]`.
Send the prompt normally: pi keeps the marker text and attaches the images in marker order, once per
number. Delete a marker to leave out its image. In a pi-droid-ui editor with image-paste support,
Backspace at the end of a marker or Delete at its start removes it in one step; in the stock editor,
remove the text as usual.

## How to paste

| Clipboard holds | Linux | Windows Terminal |
|---|---|---|
| Image data (screenshot, copied pixels) | **Ctrl+V** if the key reaches pi | **Alt+V**; terminal **Ctrl+V** also works when it sends an empty bracketed paste |
| A file copied in the file manager | **Ctrl+V**; **Ctrl+Shift+V** if the terminal supplies the path as text | Terminal **Ctrl+V**; Windows Terminal supplies only the first path for a file drop list |
| A path copied as text | Terminal **Ctrl+Shift+V**, or **Ctrl+V** if the key reaches pi | Terminal **Ctrl+V**, including Explorer's **Copy as path** |

For **Ctrl+V** or **Alt+V** handled by pi, the binding is the owner's `app.clipboard.pasteImage` key,
not a separate shortcut. pi-droid-ui forwards that key to this extension; without its integration the
key keeps pi's stock behavior. Bracketed path pastes and empty bracketed pastes work without
pi-droid-ui. A drag/drop works only when the terminal sends a bracketed paste; unbracketed drops and
paths typed by hand stay text. The public terminal hook cannot see focus: a bracketed image path or
empty paste in a built-in dialog can insert into the prompt behind it. The editor's paste-image key is
focus-scoped.

On Wayland, install `wl-paste` (`wl-clipboard`); on X11, install `xclip`. Linux reads the offered types
then picks one: copied files (`text/uri-list`), supported image bytes, or plain text. Wayland does not
fall back to a separate X11 selection. On macOS and native Windows, pi reads from its bundled native
clipboard helper; macOS can read copied files, but the Windows helper cannot. An unavailable helper
or failed read with no usable fallback reports `pi could not read the clipboard.` If Alt+V finds no
image for a copied Explorer file, use terminal Ctrl+V. Non-image paths from a copied file list are
inserted separately from image markers, so pi can collapse long path text without hiding a marker.

## What's accepted and held

- PNG, JPEG, GIF, WebP and BMP; BMP is converted to PNG in memory. Ordinary paths can be absolute,
  `~/`-relative, or relative to pi's working directory. Use quotes or POSIX backslash escapes for
  spaces, or use a local `file:///…` or `file://localhost/…` URL. Separate paths by lines, or use quotes
  or escapes for space-separated paths. Windows also accepts native drive paths such as
  `C:\Pictures\my screenshot.png`, including the single unquoted path Windows Terminal can send.
- Only local regular files are considered. UNC, device paths and remote file URLs are never opened;
  a mapped drive letter or a local link is treated as local. The final file still has to be regular,
  not a symlink. Globs and environment variables are not expanded; no URLs are fetched. The terminal
  listener checks strings only; the capture checks the files later.
- At most eight files per paste and 20 MiB per image. Image headers must give nonzero dimensions and
  at most 50 megapixels; PNG files must have a complete IEND chunk. The bytes, not the filename,
  determine image type. Pi still applies its normal image processing and resize settings on send.
- Gestures are read one at a time in order, with up to four waiting. If the queue is full, pasted
  paths go through as ordinary text; clipboard reads don't start. A path candidate that cannot become
  images goes back as the original text through pi's normal paste handling (including large-paste
  collapse). A text-only model, `images.blockImages`, and size limits still give a short notice.
  Sending cancels unfinished pastes with a notice to paste again; a session change drops them.
- Clipboard reads have a two-second deadline.
  Windows native reads cannot be cancelled or size-checked before the copy; the extension ignores
  late results and waits for the native read to finish before starting the next gesture.
- A number names one captured image for the lifetime of the pi process. New numbers skip those in
  loaded session history and in submitted prompts. A hand-typed marker for a number issued by this
  process can still attach that image if held; a never-issued number is ordinary text.
- At most 20 images and 64 MiB of base64 are held, evicting least recently used images first. If an
  entire batch cannot fit, no markers are issued. Held images survive fork and `/reload` but are
  dropped on new, resume, switch and shutdown. An evicted or dropped image is not reloaded from the
  session file: its marker is sent as text with a warning, and other held images still attach.
- No clipboard image data is written to a temporary file or logged. Sent images are saved in pi's
  session file like any other attachment. The terminal transcript shows marker text, not a thumbnail;
  Pi Remote shows the text and image count.
- Over SSH, pi reads the clipboard of the machine where pi is running and a pasted path must exist on
  that machine. tmux buffers and ordinary terminal paste carry text, not image bytes. This extension
  does not move files between machines.

## Which sends attach images

| Route in pi 1.8 | Result |
|---|---|
| Enter at the prompt, Enter to steer during a response, or the follow-up action | Runs `input` with source `interactive`. Held markers attach on send or queueing. |
| Enter or follow-up during compaction | Pi initially queues only text, without `input`. On flush, `prompt`, `steer` or `followUp` runs `input`; a marker attaches only if it is still held then. Dequeue/abort restoration is text only and rechecks on resubmit. |
| Prompt template or skill | `input` sees the submitted text **before** expansion. Pi 1.8 doesn't publicly expose template expansion, so a template that drops or reorders its arguments can leave an attachment without a marker or change the order of the labels. A marker introduced by expansion does not attach an image. |
| Built-in or extension commands that handle input directly, shell commands (`!`/`!!`), and mere editing or queue restoration | No prompt `input` hook runs for these actions. They do not attach anything. |
| RPC (including Pi Remote image prompts), extension-sourced prompts, print/JSON mode and subagent children | This extension does not attach draft images. Images supplied by the caller pass through unchanged. |
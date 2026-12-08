# Print the stable node executable to use; shared by serve and the install-time preflight.
# Some distro builds report Node 22+ but omit its TypeScript implementation entirely.
select_pi_rc_node() (
  managed=${XDG_DATA_HOME:-$HOME/.local/share}/pi-node/current/bin/node
  from_path=$(command -v node) || from_path='node on PATH'
  errors='' previous=''
  for candidate in "$managed" "$from_path"; do
    [ "$candidate" != "$previous" ] || continue
    previous=$candidate
    if [ "${candidate#/}" = "$candidate" ] || [ ! -x "$candidate" ]; then
      why='not executable or not found'
    elif "$candidate" --experimental-strip-types --input-type=module-typescript -e 'const ok: boolean = true' >/dev/null 2>&1; then
      printf '%s\n' "$candidate"
      exit 0
    else
      why='cannot run TypeScript (older Node or distro build without type stripping)'
    fi
    errors="$errors$candidate: $why; "
  done
  printf 'pi-rc: %suse the node managed by pi or a standard Node 22.19 or newer.\n' "$errors" >&2
  exit 78
)

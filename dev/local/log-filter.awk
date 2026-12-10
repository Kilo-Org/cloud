# Strip ANSI escape sequences and terminal control characters from a pane stream.
#
# Port of dev/local/log-filter.ts. One awk process per tmux pane replaces a
# tsx CLI plus a Node runtime, and the state machine keeps the same output:
# CSI/OSC/DCS/PM/APC sequences and two-character escapes are removed, CR
# overwrites the pending line (CRLF keeps it), backspace deletes the previous
# character, tab is kept, other control characters are dropped, and a trailing
# partial line is flushed at EOF.
BEGIN {
  ESC = sprintf("%c", 27)
  BEL = sprintf("%c", 7)
  # CSI final bytes are 0x40-0x7e.
  FINAL = "@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~"
  state = "normal"
  line = ""
  pending_cr = 0
}

function emit_line() {
  printf "%s\n", line
  # The Node filter wrote every line as it arrived; keep log tails live.
  fflush()
  line = ""
  pending_cr = 0
}

function process_char(c) {
  if (state == "normal") {
    if (c == ESC) {
      state = "escape"
      return
    }
    if (pending_cr) {
      pending_cr = 0
      if (c == "\n") {
        emit_line()
        return
      }
      line = ""
    }
    if (c == "\r") {
      pending_cr = 1
      return
    }
    if (c == "\n") {
      emit_line()
      return
    }
    if (c == "\b") {
      if (length(line) > 0) line = substr(line, 1, length(line) - 1)
      return
    }
    if (c == "\t") {
      line = line c
      return
    }
    if (c ~ /[[:cntrl:]]/) return
    line = line c
    return
  }
  if (state == "escape") {
    if (c == "[") {
      state = "csi"
      return
    }
    if (c == "]") {
      state = "osc"
      return
    }
    if (c == "P" || c == "^" || c == "_" || c == "X") {
      state = "controlString"
      return
    }
    if (c == "(" || c == ")" || c == "*" || c == "+" || c == "-" || c == "." || c == "/" || c == "#") {
      state = "skipNext"
      return
    }
    state = "normal"
    return
  }
  if (state == "csi") {
    if (index(FINAL, c) > 0) state = "normal"
    return
  }
  if (state == "osc") {
    if (c == BEL) state = "normal"
    else if (c == ESC) state = "oscEscape"
    return
  }
  if (state == "oscEscape") {
    state = c == "\\" ? "normal" : "osc"
    return
  }
  if (state == "controlString") {
    if (c == BEL) state = "normal"
    else if (c == ESC) state = "controlStringEscape"
    return
  }
  if (state == "controlStringEscape") {
    state = c == "\\" ? "normal" : "controlString"
    return
  }
  if (state == "skipNext") {
    state = "normal"
    return
  }
}

{
  for (i = 1; i <= length($0); i++) process_char(substr($0, i, 1))
  process_char("\n")
}

END {
  if (line != "") printf "%s\n", line
}

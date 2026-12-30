# Streaming report

The desktop window keeps playback and the committed revision visible above a
scrollable report. The report is a read-only GenUiSurface. Playback owns the
clock and the report state. Keyboard and pointer users reach the same NSH base
buttons in reading order. At small widths the controls wrap.

Use the native light and dark theme. The page uses muted, the report uses
background and foreground, secondary copy uses muted foreground, and the main
action and progress use primary. Use 12–14 pt labels, a 20 pt heading, 8 pt
control gaps, 16–24 pt section spacing and the theme's corner radius.

## Motion inventory

- Buttons use a short opacity transition on hover and press with an immediate
  focus ring. Reduced motion skips the transition.
- Each timed message advances the progress indicator and changes the stage
  label in place. The indicator shows the share of the scheduled time that the
  delivered messages take, so it moves at an even rate.
- A message that brings a new value or section starts one layout animation:
  `slow`, 360 ms, ease-out. The new block fades in and the blocks that it moves
  glide. A quarter's bar appears empty and grows to its value. The animation
  never delays a message, and the system skips it under reduced motion.
- The interpretation grows by a word in English and by a character in Chinese,
  at an even rate and without an animation. A word that is on screen does not
  fade, move or mount again when the next one arrives.
- Pause stops the clock. Restart resets the preview, cancellation and rejection
  restore the last result immediately. Labels and controls reflect the current
  state synchronously, including with reduced motion.
- In live mode the model name, received fragment count and completed A2UI
  message count replace the simulated timeline. These counters and the report
  update together at most once per display frame. The actual completion time
  is unknown. Show no synthetic percentage or delay. A completed message that
  brings a block uses the same `slow` animation as playback. Keyboard and
  pointer users start a request or cancel it with the same themed buttons.
- The live Narrative shows the available Unicode text in place. Its character
  count and body follow actual delivery without a typewriter timer, blinking
  cursor or repeated entrance motion. This also applies with reduced motion.
  Completed strong spans and list items take their normal TextView styles
  as the source grows. Hold back unresolved emphasis markers while the words
  appear. The last line can reflow as delimiters arrive. Keep
  the report, counters and controls mounted. Closing the message switches to
  the admitted document in the same slot and restores any approved citations.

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
  label in place. The indicator follows the real message count without tweening.
- Report sections and narrative phrases appear at their actual delivery time.
  Avoid repeated entrance animations that distract from text already being read.
- Pause stops the clock. Restart resets the preview, cancellation and rejection
  restore the last result immediately. Labels and controls reflect the current
  state synchronously, including with reduced motion.
- In live mode the model name, received fragment count and completed A2UI
  message count replace the simulated timeline. These counters and the report
  update together at most once per display frame. The actual completion time
  is unknown. Show no synthetic percentage, delay or transition. Keyboard and
  pointer users start a request or cancel it with the same themed buttons.
- The live Narrative shows the available Unicode text in place. Its character
  count and body follow actual delivery without a typewriter timer, blinking
  cursor or repeated entrance motion. This also applies with reduced motion.
  Completed strong spans and list items take their normal TextView styles
  as the source grows. Hold back unresolved emphasis markers while the words
  appear. The last line can reflow as delimiters arrive. Keep
  the report, counters and controls mounted. Closing the message switches to
  the admitted document in the same slot and restores any approved citations.

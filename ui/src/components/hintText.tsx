import React from 'react';

// An error hint from the server (server/src/util/errorHints.ts): plain text with
// code in `backticks`. The code is set apart by style instead, because a
// beginner told to type `'Rusty'` could reasonably type the backticks too.
// Everything stays a React text node, so markup in a hint is inert.
export default function HintText(props: {
  text: string;
  // Applied to each run of text, e.g. to highlight search matches.
  render?: (text: string) => React.ReactNode;
}) {
  const render = props.render ?? ((text: string) => text);
  return props.text
    .split(/`([^`]+)`/)
    .map((part, i) =>
      i % 2 ? (
        <code key={i}>{render(part)}</code>
      ) : (
        <React.Fragment key={i}>{render(part)}</React.Fragment>
      )
    );
}

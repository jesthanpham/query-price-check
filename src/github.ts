// GitHub Actions workflow commands (`::error file=...::message`), which show up as annotations
// on the pull request. See "Workflow commands for GitHub Actions" in GitHub's documentation.
// The runner reads them from standard output, one per line, so a value must never contain a
// raw line break (it could start a second command) and a property must not contain `:` or `,`.

/** Escapes the message after `::`: `%`, CR and LF. */
export function escapeData(text: string): string {
  return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** Escapes a property value (`file=`, `title=`): the same, plus `:` and `,`. */
export function escapeProperty(text: string): string {
  return escapeData(text).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

export interface Annotation {
  level: "error" | "warning";
  title: string;
  message: string;
  file?: string | null;
  line?: number | null;
}

/** One workflow command line. `file` and `line` are left out when unknown. */
export function annotation({ level, title, message, file, line }: Annotation): string {
  const props: string[] = [];
  if (file) props.push(`file=${escapeProperty(file)}`);
  if (file && line) props.push(`line=${line}`);
  props.push(`title=${escapeProperty(title)}`);
  return `::${level} ${props.join(",")}::${escapeData(message)}`;
}

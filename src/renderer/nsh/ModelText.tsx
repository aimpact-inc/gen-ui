import { Text, type JSX } from "nsh";
import { TextView, type TextViewClasses, type TextViewCustomNode, type TextViewDocument, type TextViewInline } from "nsh/base";
import type { ComponentContext } from "../component.ts";

export interface ModelTextProps {
  readonly ctx: ComponentContext;
  /** The prop holding model-written text. */
  readonly prop: string;
  /** Ids of cited components; each gets a marker after the text. */
  readonly citations?: () => readonly string[];
  /** Draws one citation marker; the default is `[n]`. */
  readonly renderCitation?: (componentId: string, index: number) => JSX.Element;
  readonly class?: string;
  readonly classes?: TextViewClasses;
  readonly testID?: string;
}

const CITATION = "genui-citation";

/**
 * Model-written text through NSH `TextView` as a one-paragraph `document`, never through TextView's own
 * `markdown` or `html` input, so markup characters show as written.
 */
export function ModelText(props: ModelTextProps): JSX.Element {
  const { ctx } = props;
  const document = (): TextViewDocument => {
    const value = ctx.props()[props.prop];
    const text = typeof value === "string" ? value : value === undefined ? "" : String(value);
    return withCitations({ blocks: [{ type: "paragraph", content: text.length > 0 ? [{ type: "text", text }] : [] }] }, props.citations?.() ?? []);
  };
  const renderCustom = (node: TextViewCustomNode): JSX.Element => {
    const componentId = node.attributes?.componentId ?? "";
    const index = Number(node.attributes?.index ?? "0");
    return props.renderCitation?.(componentId, index) ?? <Text>{`[${index}]`}</Text>;
  };
  return (
    <TextView
      testID={props.testID}
      document={document()}
      options={{ html: false, images: false, mdx: false, frontmatter: false, math: false }}
      links="report"
      selectable
      class={props.class}
      classes={props.classes}
      renderCustom={renderCustom}
    />
  );
}

/** Appends citation markers as custom inline nodes; model text cannot produce custom nodes. */
function withCitations(document: TextViewDocument, citations: readonly string[]): TextViewDocument {
  const { blocks } = document;
  if (citations.length === 0) return { blocks };
  const markers: TextViewInline[] = citations.map((componentId, i) => ({
    type: "custom",
    name: CITATION,
    attributes: { componentId, index: String(i + 1) },
  }));
  const last = blocks[blocks.length - 1];
  if (last && (last.type === "paragraph" || last.type === "heading")) {
    return { blocks: [...blocks.slice(0, -1), { ...last, content: [...last.content, ...markers] }] };
  }
  return { blocks: [...blocks, { type: "paragraph", content: markers }] };
}

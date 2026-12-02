import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { Button, Glyph, useKit } from "./ui";

const COLLAPSED_CHARS = 600;

/**
 * What the dispatcher said when it stopped for the user. The chip alone said 「调度员在等你回话」 and the question had
 * to be read in the session; now it is on the page, with a way into the session to answer at length.
 */
export function DispatcherReply({
  text,
  agentId,
  openAgent,
}: {
  text: string | null | undefined;
  agentId: string;
  openAgent?: (agentId: string) => void;
}) {
  const { s } = useKit();
  const [expanded, setExpanded] = useState(false);
  if (!text) return null;
  const long = text.length > COLLAPSED_CHARS;
  const shown = long && !expanded ? `${text.slice(0, COLLAPSED_CHARS).trimEnd()}…` : text;
  return (
    <View style={[s.card, { gap: 6, padding: 10 }]}>
      <View style={s.spread}>
        <View style={s.row}>
          <Glyph name="MessageCircleReply" size={13} tone="accent" />
          <Text style={[s.small, { fontWeight: "600" }]}>调度员在等你回话</Text>
        </View>
        {openAgent ? <Button label="去会话里回复" icon="ExternalLink" onPress={() => openAgent(agentId)} /> : null}
      </View>
      <Markdown>{shown}</Markdown>
      {long ? (
        <Pressable accessibilityRole="button" onPress={() => setExpanded(!expanded)}>
          <Text style={s.muted}>{expanded ? "收起" : "展开全文"}</Text>
        </Pressable>
      ) : null}
      <Text style={s.muted}>简短回复也可以在上面「新任务」里选这条需求，补充一句。</Text>
    </View>
  );
}

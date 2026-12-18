import React, { useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Ionicons } from '@expo/vector-icons';
import { colors, radius } from '../theme';
import type { ArtifactItem, ChatMessage, MessageBlock } from '../types';

interface Props {
  message: ChatMessage;
  onOpenArtifact: (art: ArtifactItem) => void;
}

interface Segment {
  kind: 'text' | 'code';
  content: string;
  lang?: string;
}

function splitMarkdownSegments(raw: string): Segment[] {
  const out: Segment[] = [];
  const rx = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(raw)) !== null) {
    if (m.index > last) {
      out.push({ kind: 'text', content: raw.slice(last, m.index) });
    }
    out.push({
      kind: 'code',
      lang: (m[1] || 'text').trim().toLowerCase(),
      content: m[2].replace(/\n$/, ''),
    });
    last = rx.lastIndex;
  }
  if (last < raw.length) {
    out.push({ kind: 'text', content: raw.slice(last) });
  }
  return out;
}

const EXT_MAP: Record<string, string> = {
  html: 'html',
  htm: 'html',
  svg: 'svg',
  js: 'js',
  javascript: 'js',
  ts: 'ts',
  typescript: 'ts',
  python: 'py',
  py: 'py',
  rust: 'rs',
  rs: 'rs',
  json: 'json',
  css: 'css',
  bash: 'sh',
  sh: 'sh',
};

function BlockCard({ block }: { block: MessageBlock }) {
  const [open, setOpen] = useState(block.type === 'thinking' && block.status === 'running');

  if (block.type === 'thinking') {
    const preview = (block.text || '').trim().slice(0, 80).replace(/\s+/g, ' ');
    return (
      <View style={styles.blockCard}>
        <TouchableOpacity
          style={styles.blockHead}
          onPress={() => {
            Haptics.selectionAsync();
            setOpen((v) => !v);
          }}
        >
          <Ionicons
            name={open ? 'chevron-down' : 'chevron-forward'}
            size={14}
            color={colors.muted}
          />
          {block.status === 'running' ? (
            <ActivityIndicator size="small" color={colors.primary} style={{ marginRight: 2 }} />
          ) : (
            <Ionicons name="bulb-outline" size={14} color={colors.primaryBright} />
          )}
          <Text style={styles.blockTitle} numberOfLines={1}>
            {block.status === 'running' ? 'Thinking…' : 'Thought process'}
            {!open && preview ? `  ${preview}` : ''}
          </Text>
        </TouchableOpacity>
        {open && !!block.text && (
          <Text style={styles.blockBody}>{block.text}</Text>
        )}
      </View>
    );
  }

  if (block.type === 'sources') {
    const count = block.items?.length || 0;
    return (
      <View style={styles.blockCard}>
        <TouchableOpacity
          style={styles.blockHead}
          onPress={() => {
            Haptics.selectionAsync();
            setOpen((v) => !v);
          }}
        >
          <Ionicons
            name={open ? 'chevron-down' : 'chevron-forward'}
            size={14}
            color={colors.muted}
          />
          {block.status === 'running' ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : (
            <Ionicons name="globe-outline" size={14} color={colors.primaryBright} />
          )}
          <Text style={styles.blockTitle}>
            {block.status === 'running'
              ? 'Searching the web…'
              : `Searched the web · ${count} source${count === 1 ? '' : 's'}`}
          </Text>
        </TouchableOpacity>
        {open && !!block.items?.length && (
          <View style={styles.sourceWrap}>
            {block.items.map((src, idx) => (
              <TouchableOpacity
                key={`${src.url || idx}`}
                style={styles.sourceChip}
                onPress={() => src.url && Linking.openURL(src.url)}
              >
                <Text style={styles.sourceIdx}>{src.index ?? idx + 1}</Text>
                <Text style={styles.sourceDomain} numberOfLines={1}>
                  {src.domain || src.title || src.url}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        )}
      </View>
    );
  }

  if (block.type === 'tool') {
    const label = block.name || 'tool';
    const argPreview = block.input
      ? Object.values(block.input)
          .map((v) => String(v))
          .join(' ')
          .slice(0, 60)
      : '';
    return (
      <View style={styles.blockCard}>
        <TouchableOpacity
          style={styles.blockHead}
          onPress={() => {
            Haptics.selectionAsync();
            setOpen((v) => !v);
          }}
        >
          <Ionicons
            name={open ? 'chevron-down' : 'chevron-forward'}
            size={14}
            color={colors.muted}
          />
          {block.status === 'running' ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : (
            <Ionicons
              name={block.isError ? 'alert-circle-outline' : 'terminal-outline'}
              size={14}
              color={block.isError ? colors.err : colors.primaryBright}
            />
          )}
          <Text style={styles.blockTitle} numberOfLines={1}>
            {label}
            {argPreview ? ` · ${argPreview}` : ''}
          </Text>
        </TouchableOpacity>
        {open && (
          <View style={styles.toolBody}>
            {block.input ? (
              <Text style={styles.toolMono}>{JSON.stringify(block.input, null, 2)}</Text>
            ) : null}
            {block.output ? (
              <Text style={[styles.toolMono, { color: colors.inkSoft, marginTop: 6 }]}>
                {block.output.slice(0, 2000)}
              </Text>
            ) : null}
          </View>
        )}
      </View>
    );
  }

  return null;
}

export function MessageBubble({ message, onOpenArtifact }: Props) {
  const [copied, setCopied] = useState(false);

  if (message.role === 'user') {
    return (
      <View style={styles.userRow}>
        <View style={styles.userBubble}>
          {message.isShell && (
            <Text style={styles.shellBadge}>$_ Shell</Text>
          )}
          <Text style={styles.userText}>{message.text}</Text>
        </View>
      </View>
    );
  }

  const isRunning = message.status === 'running';
  const isStopped = message.status === 'cancelled';
  const segments = splitMarkdownSegments(message.text || '');

  const handleCopyAll = async () => {
    await Clipboard.setStringAsync(message.text || '');
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <View style={styles.asstWrap}>
      <View style={styles.asstHead}>
        <View
          style={[
            styles.dot,
            {
              backgroundColor: isRunning
                ? colors.primary
                : message.status === 'error'
                  ? colors.err
                  : colors.primaryBright,
            },
          ]}
        />
        <Text style={styles.asstName} numberOfLines={1}>
          {message.agent || 'Virelia'}
        </Text>
        {!!message.model && message.model !== message.agent && (
          <Text style={styles.asstModel} numberOfLines={1}>
            {message.model}
          </Text>
        )}
        {isRunning && (
          <Text style={styles.streamingTag}>Streaming…</Text>
        )}
      </View>

      {(message.blocks || []).map((b, i) => (
        <BlockCard key={`${b.id || b.type}-${i}`} block={b} />
      ))}

      {segments.map((seg, i) => {
        if (seg.kind === 'code') {
          const lang = seg.lang || 'text';
          const ext = EXT_MAP[lang] || 'txt';
          const art: ArtifactItem = {
            title: `snippet-${i + 1}.${ext}`,
            lang,
            code: seg.content,
          };
          return (
            <View key={`code-${i}`} style={styles.codeBox}>
              <View style={styles.codeHead}>
                <Text style={styles.codeLang}>{lang}</Text>
                <View style={styles.codeActions}>
                  <TouchableOpacity
                    style={styles.codeBtn}
                    onPress={() => {
                      Haptics.selectionAsync();
                      onOpenArtifact(art);
                    }}
                  >
                    <Ionicons name="sparkles-outline" size={12} color={colors.primaryBright} />
                    <Text style={styles.codeBtnText}>
                      {['html', 'htm', 'svg'].includes(lang) ? 'Preview' : 'Artifact'}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.codeBtn}
                    onPress={async () => {
                      await Clipboard.setStringAsync(seg.content);
                      Haptics.selectionAsync();
                    }}
                  >
                    <Ionicons name="copy-outline" size={12} color={colors.muted} />
                    <Text style={styles.codeBtnText}>Copy</Text>
                  </TouchableOpacity>
                </View>
              </View>
              <Text style={styles.codeText}>{seg.content}</Text>
            </View>
          );
        }
        const clean = seg.content.trim();
        if (!clean) return null;
        return (
          <Text key={`txt-${i}`} style={styles.asstText} selectable>
            {clean}
          </Text>
        );
      })}

      {!isRunning && (
        <View style={styles.asstFoot}>
          {isStopped && (
            <View style={styles.stoppedPill}>
              <Text style={styles.stoppedText}>Stopped</Text>
            </View>
          )}
          {!!message.elapsedSec && (
            <Text style={styles.metaText}>{message.elapsedSec}s</Text>
          )}
          {!!message.tokens?.output && (
            <Text style={styles.metaText}>{message.tokens.output} tok</Text>
          )}
          {!!message.text && (
            <TouchableOpacity style={styles.footBtn} onPress={handleCopyAll}>
              <Ionicons
                name={copied ? 'checkmark' : 'copy-outline'}
                size={13}
                color={copied ? colors.ok : colors.muted}
              />
              <Text style={[styles.footBtnText, copied && { color: colors.ok }]}>
                {copied ? 'Copied' : 'Copy'}
              </Text>
            </TouchableOpacity>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  userRow: { alignItems: 'flex-end', marginBottom: 18 },
  userBubble: {
    maxWidth: '86%',
    backgroundColor: colors.userBubble,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 18,
    borderBottomRightRadius: 6,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  shellBadge: {
    color: colors.primaryBright,
    fontSize: 11,
    fontWeight: '600',
    marginBottom: 4,
  },
  userText: { color: colors.ink, fontSize: 15.5, lineHeight: 22 },
  asstWrap: { marginBottom: 22 },
  asstHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    marginBottom: 8,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  asstName: { color: colors.ink, fontSize: 13.5, fontWeight: '600' },
  asstModel: { color: colors.muted, fontSize: 12, flexShrink: 1 },
  streamingTag: { color: colors.primaryBright, fontSize: 12, fontWeight: '500' },
  blockCard: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radius.md,
    marginBottom: 8,
    overflow: 'hidden',
  },
  blockHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  blockTitle: { color: colors.inkSoft, fontSize: 13, flex: 1 },
  blockBody: {
    color: colors.muted,
    fontSize: 13,
    lineHeight: 19,
    paddingHorizontal: 12,
    paddingBottom: 11,
  },
  sourceWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 12,
    paddingBottom: 10,
  },
  sourceChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
    maxWidth: 190,
  },
  sourceIdx: {
    color: colors.primaryBright,
    fontSize: 11,
    fontWeight: '700',
  },
  sourceDomain: { color: colors.inkSoft, fontSize: 12, flexShrink: 1 },
  toolBody: {
    backgroundColor: colors.codeBg,
    padding: 10,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  toolMono: {
    color: colors.muted,
    fontFamily: 'monospace',
    fontSize: 11.5,
    lineHeight: 17,
  },
  asstText: {
    color: colors.ink,
    fontSize: 15.5,
    lineHeight: 24,
    marginBottom: 8,
  },
  codeBox: {
    backgroundColor: colors.codeBg,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    marginVertical: 8,
    overflow: 'hidden',
  },
  codeHead: {
    backgroundColor: colors.codeHead,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  codeLang: {
    color: colors.muted,
    fontFamily: 'monospace',
    fontSize: 11.5,
    textTransform: 'uppercase',
  },
  codeActions: { flexDirection: 'row', gap: 10 },
  codeBtn: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  codeBtnText: { color: colors.inkSoft, fontSize: 12 },
  codeText: {
    color: colors.ink,
    fontFamily: 'monospace',
    fontSize: 12.5,
    lineHeight: 18.5,
    padding: 12,
  },
  asstFoot: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 4,
  },
  stoppedPill: {
    backgroundColor: colors.primaryTint,
    borderWidth: 1,
    borderColor: colors.primaryBorder,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  stoppedText: { color: colors.primaryBright, fontSize: 11, fontWeight: '600' },
  metaText: { color: colors.muted, fontSize: 12 },
  footBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 2 },
  footBtnText: { color: colors.muted, fontSize: 12 },
});

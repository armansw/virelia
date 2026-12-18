import React from 'react';
import {
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors, radius } from '../theme';
import type { ConnectionItem } from '../types';

interface Props {
  connections: ConnectionItem[];
  refreshing: boolean;
  onRefresh: () => void;
  onSelectModel: (id: string) => void;
}

export function ConnectionsScreen({
  connections,
  refreshing,
  onRefresh,
  onSelectModel,
}: Props) {
  const local = connections.filter((c) => c.category === 'local' || c.provider === 'violet');
  const subs = connections.filter((c) => c.category !== 'local' && c.provider !== 'violet');

  const renderCard = (c: ConnectionItem) => {
    const online = Boolean(c.enabled && (c.connected !== false));
    return (
      <TouchableOpacity
        key={c.id}
        style={styles.card}
        onPress={() => onSelectModel(c.id)}
      >
        <View style={{ flex: 1 }}>
          <View style={styles.rowTop}>
            <View
              style={[
                styles.dot,
                { backgroundColor: online ? colors.ok : colors.muted },
              ]}
            />
            <Text style={styles.name}>{c.label}</Text>
          </View>
          <Text style={styles.meta} numberOfLines={1}>
            {c.model || c.defaultModel || c.provider}
            {c.statusDetail ? ` · ${c.statusDetail}` : ''}
          </Text>
        </View>
        <Ionicons name="chevron-forward" size={16} color={colors.muted} />
      </TouchableOpacity>
    );
  };

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={colors.primary}
        />
      }
    >
      <Text style={styles.h1}>Models &amp; Connections</Text>
      <Text style={styles.sub}>
        Tap any active model to start chatting with it immediately.
      </Text>

      <Text style={styles.section}>LOCAL GPU MODELS ({local.length})</Text>
      {local.length ? (
        local.map(renderCard)
      ) : (
        <Text style={styles.empty}>No local models discovered on this server.</Text>
      )}

      <Text style={styles.section}>SUBSCRIPTIONS &amp; APIS ({subs.length})</Text>
      {subs.length ? (
        subs.map(renderCard)
      ) : (
        <Text style={styles.empty}>No cloud connections configured yet.</Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, paddingBottom: 40 },
  h1: { color: colors.ink, fontSize: 22, fontWeight: '700' },
  sub: { color: colors.muted, fontSize: 13.5, marginTop: 4, marginBottom: 18 },
  section: {
    color: colors.muted,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
    marginTop: 14,
    marginBottom: 8,
  },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.sheet,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radius.md,
    paddingHorizontal: 14,
    paddingVertical: 13,
    marginBottom: 8,
  },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  name: { color: colors.ink, fontSize: 15, fontWeight: '600' },
  meta: { color: colors.muted, fontSize: 12.5, marginTop: 3 },
  empty: { color: colors.muted, fontSize: 13, marginBottom: 12 },
});

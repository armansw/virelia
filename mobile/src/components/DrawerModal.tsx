import React, { useState } from 'react';
import {
  Modal,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../theme';
import type { SessionSummary, UserProfile } from '../types';

export type AppView = 'chat' | 'connections' | 'settings';

interface Props {
  visible: boolean;
  activeView: AppView;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  connected: boolean;
  user: UserProfile | null;
  onClose: () => void;
  onNewChat: () => void;
  onSelectView: (v: AppView) => void;
  onSelectSession: (id: string) => void;
  onDeleteSession: (id: string) => void;
}

export function DrawerModal({
  visible,
  activeView,
  sessions,
  activeSessionId,
  connected,
  user,
  onClose,
  onNewChat,
  onSelectView,
  onSelectSession,
  onDeleteSession,
}: Props) {
  const [query, setQuery] = useState('');
  const filtered = sessions.filter((s) =>
    !query.trim()
      ? true
      : (s.title || '').toLowerCase().includes(query.trim().toLowerCase()),
  );

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.drawer} onPress={(e) => e.stopPropagation()}>
          <SafeAreaView style={{ flex: 1 }}>
            <View style={styles.head}>
              <View style={styles.brandRow}>
                <Ionicons name="sparkles" size={18} color={colors.primary} />
                <Text style={styles.brand}>Virelia</Text>
                <View style={[styles.livePill, !connected && { opacity: 0.5 }]}>
                  <View
                    style={[
                      styles.liveDot,
                      { backgroundColor: connected ? colors.ok : colors.warn },
                    ]}
                  />
                  <Text style={styles.liveTxt}>{connected ? 'Live' : 'Sync'}</Text>
                </View>
              </View>
              <TouchableOpacity style={styles.closeBtn} onPress={onClose}>
                <Ionicons name="close" size={20} color={colors.muted} />
              </TouchableOpacity>
            </View>

            <TouchableOpacity
              style={styles.newChatBtn}
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                onNewChat();
                onClose();
              }}
            >
              <Ionicons name="add" size={18} color={colors.primaryBright} />
              <Text style={styles.newChatTxt}>New chat</Text>
            </TouchableOpacity>

            <View style={styles.nav}>
              {(
                [
                  ['chat', 'chatbubble-outline', 'Chat'],
                  ['connections', 'git-network-outline', 'Models & Connections'],
                  ['settings', 'settings-outline', 'Settings'],
                ] as const
              ).map(([v, icon, label]) => {
                const active = activeView === v;
                return (
                  <TouchableOpacity
                    key={v}
                    style={[styles.navItem, active && styles.navItemActive]}
                    onPress={() => {
                      Haptics.selectionAsync();
                      onSelectView(v);
                      onClose();
                    }}
                  >
                    <Ionicons
                      name={icon}
                      size={17}
                      color={active ? colors.primaryBright : colors.muted}
                    />
                    <Text style={[styles.navTxt, active && styles.navTxtActive]}>
                      {label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={styles.searchWrap}>
              <Ionicons name="search" size={14} color={colors.muted} />
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder="Search chats…"
                placeholderTextColor={colors.muted}
                style={styles.searchInput}
              />
            </View>

            <Text style={styles.sectionLabel}>RECENTS</Text>
            <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 16 }}>
              {filtered.map((s) => {
                const active = s.id === activeSessionId && activeView === 'chat';
                return (
                  <TouchableOpacity
                    key={s.id}
                    style={[styles.sessRow, active && styles.sessRowActive]}
                    onPress={() => {
                      Haptics.selectionAsync();
                      onSelectSession(s.id);
                      onClose();
                    }}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={styles.sessTitle} numberOfLines={1}>
                        {s.title || 'New chat'}
                      </Text>
                      <Text style={styles.sessMeta} numberOfLines={1}>
                        {s.mode || 'auto'}
                        {s.running ? ' · Streaming…' : ''}
                      </Text>
                    </View>
                    <TouchableOpacity
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      onPress={() => onDeleteSession(s.id)}
                    >
                      <Ionicons name="close" size={15} color={colors.muted} />
                    </TouchableOpacity>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>

            <View style={styles.foot}>
              <View style={styles.avatar}>
                <Text style={styles.avatarTxt}>
                  {(user?.firstName || user?.username || 'A').slice(0, 1).toUpperCase()}
                </Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.footName} numberOfLines={1}>
                  {user?.firstName || user?.username || 'Owner'}
                </Text>
                <Text style={styles.footRole}>{user?.role || 'admin'}</Text>
              </View>
            </View>
          </SafeAreaView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(6, 4, 12, 0.72)',
    flexDirection: 'row',
  },
  drawer: {
    width: '82%',
    maxWidth: 320,
    backgroundColor: colors.sheet,
    borderRightWidth: 1,
    borderRightColor: colors.border,
    paddingHorizontal: 14,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
  },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  brand: { color: colors.ink, fontSize: 19, fontWeight: '700' },
  livePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: colors.surface,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
  },
  liveDot: { width: 6, height: 6, borderRadius: 3 },
  liveTxt: { color: colors.inkSoft, fontSize: 11, fontWeight: '500' },
  closeBtn: { padding: 6 },
  newChatBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: colors.primaryTint,
    borderWidth: 1,
    borderColor: colors.primaryBorder,
    borderRadius: 12,
    paddingVertical: 11,
    marginBottom: 12,
  },
  newChatTxt: { color: colors.ink, fontSize: 14.5, fontWeight: '600' },
  nav: { gap: 4, marginBottom: 12 },
  navItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 10,
  },
  navItemActive: { backgroundColor: colors.surface2 },
  navTxt: { color: colors.muted, fontSize: 14, fontWeight: '500' },
  navTxtActive: { color: colors.ink, fontWeight: '600' },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: 10,
    paddingHorizontal: 10,
    height: 38,
    marginBottom: 10,
  },
  searchInput: { flex: 1, color: colors.ink, fontSize: 13.5 },
  sectionLabel: {
    color: colors.muted,
    fontSize: 10.5,
    fontWeight: '700',
    letterSpacing: 0.8,
    paddingHorizontal: 6,
    marginBottom: 6,
  },
  sessRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 10,
    marginBottom: 2,
  },
  sessRowActive: { backgroundColor: colors.surface2 },
  sessTitle: { color: colors.ink, fontSize: 14, fontWeight: '500' },
  sessMeta: { color: colors.muted, fontSize: 11.5, marginTop: 2 },
  foot: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 12,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  avatar: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarTxt: { color: colors.primaryBright, fontSize: 13, fontWeight: '700' },
  footName: { color: colors.ink, fontSize: 13.5, fontWeight: '600' },
  footRole: { color: colors.muted, fontSize: 11.5 },
});

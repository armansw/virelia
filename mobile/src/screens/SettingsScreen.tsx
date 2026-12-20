import React, { useEffect, useState } from 'react';
import { Platform, ScrollView, StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors, radius } from '../theme';
import type { UserProfile } from '../types';
import { loadUpdatePrefs, saveUpdatePrefs } from '../update';
import { APP_VERSION } from '../version';

interface Props {
  serverUrl: string;
  connected: boolean;
  user: UserProfile | null;
  onSignOut: () => void;
}

export function SettingsScreen({ serverUrl, connected, user, onSignOut }: Props) {
  const [checkUpdates, setCheckUpdates] = useState(true);
  useEffect(() => {
    loadUpdatePrefs().then((p) => setCheckUpdates(p.enabled));
  }, []);
  const toggleUpdates = (on: boolean) => {
    setCheckUpdates(on);
    saveUpdatePrefs({ enabled: on, skip: '', snoozeUntil: 0 });
  };

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <Text style={styles.h1}>Settings</Text>

      <View style={styles.card}>
        <Text style={styles.label}>Active Server</Text>
        <Text style={styles.value} selectable>
          {serverUrl}
        </Text>
        <View style={styles.statusRow}>
          <View
            style={[
              styles.dot,
              { backgroundColor: connected ? colors.ok : colors.warn },
            ]}
          />
          <Text style={styles.statusTxt}>
            {connected ? 'Live SSE stream connected' : 'Reconnecting…'}
          </Text>
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.label}>Signed-in Account</Text>
        <Text style={styles.value}>
          {user?.firstName || user?.username || 'Owner'} ({user?.role || 'admin'})
        </Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.label}>About</Text>
        <Text style={styles.value}>Virelia {APP_VERSION}</Text>
        {Platform.OS === 'android' ? (
          <View style={styles.switchRow}>
            <View style={styles.switchText}>
              <Text style={styles.statusTxt}>Check for app updates</Text>
              <Text style={styles.hint}>Asks GitHub for the latest release. Nothing about you is sent.</Text>
            </View>
            <Switch
              value={checkUpdates}
              onValueChange={toggleUpdates}
              trackColor={{ false: colors.border, true: colors.primary }}
              thumbColor={colors.white}
            />
          </View>
        ) : null}
      </View>

      <TouchableOpacity style={styles.dangerBtn} onPress={onSignOut}>
        <Ionicons name="log-out-outline" size={18} color={colors.err} />
        <Text style={styles.dangerTxt}>Switch Server / Sign Out</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 12 },
  h1: { color: colors.ink, fontSize: 22, fontWeight: '700', marginBottom: 4 },
  card: {
    backgroundColor: colors.sheet,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radius.md,
    padding: 15,
  },
  label: { color: colors.muted, fontSize: 12, fontWeight: '600', marginBottom: 4 },
  value: { color: colors.ink, fontSize: 14.5, fontWeight: '500' },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: 10 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  statusTxt: { color: colors.inkSoft, fontSize: 13 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 12 },
  switchText: { flex: 1 },
  hint: { color: colors.muted, fontSize: 12, marginTop: 2 },
  dangerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: 'rgba(248, 113, 113, 0.12)',
    borderWidth: 1,
    borderColor: 'rgba(248, 113, 113, 0.35)',
    borderRadius: radius.md,
    paddingVertical: 13,
    marginTop: 8,
  },
  dangerTxt: { color: colors.err, fontSize: 14.5, fontWeight: '600' },
});

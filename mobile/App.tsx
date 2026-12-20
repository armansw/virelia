import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  KeyboardAvoidingView,
  Linking,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Ionicons } from '@expo/vector-icons';
import { colors, radius } from './src/theme';
import {
  clearCredentials,
  loadCredentials,
  saveCredentials,
  VireliaClient,
} from './src/api';
import type {
  ArtifactItem,
  ChatMessage,
  ConnectionItem,
  SessionSummary,
  StoredCredentials,
  ThinkingMode,
  UserProfile,
  WebSearchMode,
} from './src/types';
import { AuthScreen } from './src/screens/AuthScreen';
import { ConnectionsScreen } from './src/screens/ConnectionsScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';
import { checkForAppUpdate, skipUpdate, snoozeUpdate } from './src/update';
import { MessageBubble } from './src/components/MessageBubble';
import { PickerSheet, type SheetOption } from './src/components/PickerSheet';
import { ArtifactModal } from './src/components/ArtifactModal';
import { DrawerModal, type AppView } from './src/components/DrawerModal';

const STARTERS = [
  { title: 'Deep technical research', prompt: 'Search the web and give me a concise technical breakdown of the latest breakthroughs in local LLM quantization.' },
  { title: 'Interactive HTML preview', prompt: 'Create a single-file interactive dark-purple HTML/CSS/JS shader card I can preview in Artifacts.' },
  { title: 'Systems debugging', prompt: 'Help me design a fast zero-copy streaming parser with strict memory bounds.' },
  { title: 'Code & shell workflow', prompt: 'Check the workspace status and suggest the highest-impact cleanup improvements.' },
];

const THINKING_OPTIONS: SheetOption[] = [
  { id: 'auto', title: 'Auto', subtitle: 'Adapts reasoning depth to prompt complexity' },
  { id: 'none', title: 'Off', subtitle: 'Fastest direct responses without reasoning trace' },
  { id: 'low', title: 'Low', subtitle: 'Brief sanity-check reasoning' },
  { id: 'medium', title: 'Medium', subtitle: 'Balanced multi-step reasoning' },
  { id: 'high', title: 'High', subtitle: 'Maximum deep reasoning budget' },
];

const WEB_OPTIONS: SheetOption[] = [
  { id: 'auto', title: 'Auto', subtitle: 'Searches live web automatically when fresh info helps' },
  { id: 'on', title: 'Always on', subtitle: 'Fetch live web sources before every answer' },
  { id: 'off', title: 'Off', subtitle: 'Offline only — rely purely on model weights' },
];

function VireliaApp() {
  const [booting, setBooting] = useState(true);
  const [creds, setCreds] = useState<StoredCredentials | null>(null);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [connected, setConnected] = useState(false);

  const [activeView, setActiveView] = useState<AppView>('chat');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [connections, setConnections] = useState<ConnectionItem[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSession, setActiveSession] = useState<SessionSummary | null>(null);
  const [refreshingConns, setRefreshingConns] = useState(false);

  const [draft, setDraft] = useState('');
  const [thinking, setThinking] = useState<ThinkingMode>('auto');
  const [webSearch, setWebSearch] = useState<WebSearchMode>('auto');
  const [sheet, setSheet] = useState<'model' | 'thinking' | 'web' | null>(null);
  const [artifact, setArtifact] = useState<ArtifactItem | null>(null);

  const clientRef = useRef<VireliaClient | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const listRef = useRef<FlatList<ChatMessage>>(null);

  useEffect(() => {
    activeSessionIdRef.current = activeSession?.id || null;
  }, [activeSession?.id]);

  // Offer a newer APK on start and when the app returns to the foreground.
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let cancelled = false;
    let showing = false;
    const run = async (force: boolean) => {
      const update = await checkForAppUpdate({ force });
      if (!update || cancelled || showing) return;
      showing = true;
      const done = () => {
        showing = false;
      };
      Alert.alert(
        `Virelia ${update.version} is available`,
        update.notes || 'A new version of the Android app is ready to download.',
        [
          { text: 'Skip this version', onPress: () => skipUpdate(update.version).finally(done) },
          { text: 'Later', style: 'cancel', onPress: () => snoozeUpdate().finally(done) },
          { text: 'Download', onPress: () => Linking.openURL(update.apkUrl).catch(() => {}).finally(done) },
        ],
        { cancelable: true, onDismiss: () => snoozeUpdate().finally(done) },
      );
    };
    run(true);
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') run(false);
    });
    return () => {
      cancelled = true;
      sub.remove();
    };
  }, []);

  const hydrateAll = useCallback(async (client: VireliaClient) => {
    const [meRes, connRes, sessRes] = await Promise.all([
      client.getMe(),
      client.getConnections(),
      client.getSessions(),
    ]);
    setUser(meRes.user);
    setConnections(connRes.connections || []);
    const list = sessRes.sessions || [];
    setSessions(list);
    if (list.length > 0) {
      const full = await client.getSession(list[0].id);
      setActiveSession(full.session);
    } else {
      setActiveSession(null);
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const stored = await loadCredentials();
        if (stored) {
          const client = new VireliaClient(stored.serverUrl, stored.token);
          clientRef.current = client;
          await hydrateAll(client);
          setCreds(stored);
        }
      } catch {
        // Stored token expired or server unreachable; show auth screen
      } finally {
        setBooting(false);
      }
    })();
  }, [hydrateAll]);

  useEffect(() => {
    if (!creds || !clientRef.current) return;
    const unsub = clientRef.current.subscribeEvents({
      onConnected: () => setConnected(true),
      onDisconnected: () => setConnected(false),
      onEvent: (event, data) => {
        if (event === 'session_updated' && data?.id) {
          setSessions((prev) => {
            const exists = prev.some((s) => s.id === data.id);
            const next = exists
              ? prev.map((s) => (s.id === data.id ? { ...s, ...data } : s))
              : [data, ...prev];
            return next;
          });
          setActiveSession((prev) =>
            prev && prev.id === data.id ? { ...prev, ...data, messages: prev.messages } : prev,
          );
        } else if (event === 'session_deleted' && data?.id) {
          setSessions((prev) => prev.filter((s) => s.id !== data.id));
          setActiveSession((prev) => (prev?.id === data.id ? null : prev));
        } else if (event === 'message_delta' && data?.sessionId && data?.message) {
          if (activeSessionIdRef.current !== data.sessionId) return;
          const incoming: ChatMessage = data.message;
          setActiveSession((prev) => {
            if (!prev || prev.id !== data.sessionId) return prev;
            const msgs = prev.messages || [];
            const idx = msgs.findIndex((m) => m.id === incoming.id);
            const nextMsgs =
              idx >= 0
                ? msgs.map((m, i) => (i === idx ? incoming : m))
                : [...msgs, incoming];
            return {
              ...prev,
              running: incoming.status === 'running' ? true : prev.running,
              messages: nextMsgs,
            };
          });
        } else if (event === 'job_finished' && data?.sessionId) {
          if (activeSessionIdRef.current === data.sessionId) {
            setActiveSession((prev) =>
              prev && prev.id === data.sessionId ? { ...prev, running: false } : prev,
            );
          }
        }
      },
    });
    return unsub;
  }, [creds]);

  const handleAuthenticated = async (nextCreds: StoredCredentials, nextUser: UserProfile) => {
    await saveCredentials(nextCreds);
    const client = new VireliaClient(nextCreds.serverUrl, nextCreds.token);
    clientRef.current = client;
    setUser(nextUser);
    setCreds(nextCreds);
    await hydrateAll(client);
  };

  const handleSignOut = async () => {
    await clearCredentials();
    clientRef.current = null;
    setCreds(null);
    setUser(null);
    setActiveSession(null);
    setSessions([]);
    setConnections([]);
    setConnected(false);
  };

  const selectSession = async (id: string) => {
    const client = clientRef.current;
    if (!client) return;
    setActiveView('chat');
    try {
      const res = await client.getSession(id);
      setActiveSession(res.session);
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Could not load session');
    }
  };

  const createNewChat = async (modeOverride?: string) => {
    const client = clientRef.current;
    if (!client) return null;
    const mode = modeOverride || activeSession?.mode || 'auto';
    const res = await client.createSession({ kind: 'chat', mode, readOnly: false });
    setSessions((prev) => [res.session, ...prev.filter((s) => s.id !== res.session.id)]);
    setActiveSession({ ...res.session, messages: [] });
    setActiveView('chat');
    return res.session;
  };

  const deleteSession = async (id: string) => {
    const client = clientRef.current;
    if (!client) return;
    await client.deleteSession(id);
    setSessions((prev) => prev.filter((s) => s.id !== id));
    if (activeSession?.id === id) setActiveSession(null);
  };

  const handleSelectMode = async (modeId: string) => {
    const client = clientRef.current;
    if (!client) return;
    if (!activeSession) {
      await createNewChat(modeId);
      return;
    }
    const res = await client.patchSession(activeSession.id, { mode: modeId });
    setActiveSession((prev) => (prev ? { ...prev, ...res.session, messages: prev.messages } : res.session));
  };

  const handleSend = async (overrideText?: string) => {
    const client = clientRef.current;
    if (!client) return;
    const text = (overrideText ?? draft).trim();
    if (!text) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (!overrideText) setDraft('');
    try {
      let target = activeSession;
      if (!target) {
        target = await createNewChat();
      }
      if (!target) return;
      setActiveSession((prev) => (prev ? { ...prev, running: true } : prev));
      await client.sendMessage(target.id, { text, thinking, webSearch });
      setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 120);
    } catch (err: any) {
      setActiveSession((prev) => (prev ? { ...prev, running: false } : prev));
      Alert.alert('Send failed', err?.message || 'Unable to send message');
    }
  };

  const handleStop = async () => {
    const client = clientRef.current;
    if (!client || !activeSession) return;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    try {
      await client.cancelSession(activeSession.id);
    } catch {
      // ignore
    }
  };

  const modelOptions: SheetOption[] = useMemo(() => {
    const opts: SheetOption[] = [
      {
        id: 'auto',
        title: 'Auto Orchestrator',
        subtitle: 'Routes automatically to the best available model',
        badge: 'Smart',
        group: 'Orchestrator',
      },
    ];
    for (const c of connections) {
      if (c.category === 'local' || c.provider === 'violet') {
        opts.push({
          id: c.id,
          title: c.label,
          subtitle: c.model || c.defaultModel || 'Local GPU',
          badge: 'Uncensored',
          group: 'Local GPU Models',
          disabled: !c.enabled,
        });
      }
    }
    for (const c of connections) {
      if (c.category !== 'local' && c.provider !== 'violet') {
        opts.push({
          id: c.id,
          title: c.label,
          subtitle: c.statusDetail || c.model || c.provider,
          badge: c.connected === false ? 'Offline' : undefined,
          group: 'Subscriptions & Cloud',
          disabled: !c.enabled,
        });
      }
    }
    return opts;
  }, [connections]);

  const activeModelLabel = useMemo(() => {
    const m = activeSession?.mode || 'auto';
    if (m === 'auto') return 'Auto';
    return connections.find((c) => c.id === m)?.label || m;
  }, [activeSession?.mode, connections]);

  const latestArtifact = useMemo<ArtifactItem | null>(() => {
    const msgs = activeSession?.messages || [];
    const rx = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
    let found: ArtifactItem | null = null;
    for (const msg of msgs) {
      if (msg.role !== 'assistant' || !msg.text) continue;
      let match: RegExpExecArray | null;
      while ((match = rx.exec(msg.text)) !== null) {
        const lang = (match[1] || 'text').trim().toLowerCase();
        const code = match[2].replace(/\n$/, '');
        if (code.trim()) found = { title: `artifact.${lang || 'txt'}`, lang, code };
      }
    }
    return found;
  }, [activeSession?.messages]);

  if (booting) {
    return (
      <View style={styles.bootWrap}>
        <StatusBar style="light" />
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  if (!creds) {
    return (
      <>
        <StatusBar style="light" />
        <AuthScreen onAuthenticated={handleAuthenticated} />
      </>
    );
  }

  const messages = activeSession?.messages || [];
  const isRunning = Boolean(
    activeSession?.running || messages.some((m) => m.status === 'running'),
  );

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      <StatusBar style="light" />

      {/* Header */}
      <View style={styles.topbar}>
        <TouchableOpacity
          style={styles.iconBtn}
          onPress={() => {
            Haptics.selectionAsync();
            setDrawerOpen(true);
          }}
        >
          <Ionicons name="menu" size={22} color={colors.ink} />
        </TouchableOpacity>
        <Text style={styles.topTitle} numberOfLines={1}>
          {activeView === 'chat'
            ? activeSession?.title || 'Virelia'
            : activeView === 'connections'
              ? 'Connections'
              : 'Settings'}
        </Text>
        <View style={styles.topRight}>
          {activeView === 'chat' && latestArtifact && (
            <TouchableOpacity
              style={styles.iconBtn}
              onPress={() => {
                Haptics.selectionAsync();
                setArtifact(latestArtifact);
              }}
            >
              <Ionicons name="code-slash-outline" size={19} color={colors.primaryBright} />
            </TouchableOpacity>
          )}
          <TouchableOpacity
            style={styles.iconBtn}
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              createNewChat();
            }}
          >
            <Ionicons name="create-outline" size={20} color={colors.ink} />
          </TouchableOpacity>
        </View>
      </View>

      {activeView === 'connections' ? (
        <ConnectionsScreen
          connections={connections}
          refreshing={refreshingConns}
          onRefresh={async () => {
            if (!clientRef.current) return;
            setRefreshingConns(true);
            try {
              const res = await clientRef.current.getConnections();
              setConnections(res.connections || []);
            } finally {
              setRefreshingConns(false);
            }
          }}
          onSelectModel={async (id) => {
            await handleSelectMode(id);
            setActiveView('chat');
          }}
        />
      ) : activeView === 'settings' ? (
        <SettingsScreen
          serverUrl={creds.serverUrl}
          connected={connected}
          user={user}
          onSignOut={handleSignOut}
        />
      ) : (
        <KeyboardAvoidingView
          style={{ flex: 1 }}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          {messages.length === 0 ? (
            <View style={styles.welcomeWrap}>
              <Ionicons name="sparkles" size={30} color={colors.primary} />
              <Text style={styles.welcomeTitle}>How can I help today?</Text>
              <Text style={styles.welcomeSub}>
                Local uncensored GPU models &amp; cloud subscriptions in one place.
              </Text>
              <View style={styles.starters}>
                {STARTERS.map((s) => (
                  <TouchableOpacity
                    key={s.title}
                    style={styles.starterCard}
                    onPress={() => handleSend(s.prompt)}
                  >
                    <Text style={styles.starterTitle}>{s.title}</Text>
                    <Text style={styles.starterDesc} numberOfLines={2}>
                      {s.prompt}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          ) : (
            <FlatList
              ref={listRef}
              data={messages}
              keyExtractor={(item) => item.id}
              contentContainerStyle={styles.msgList}
              renderItem={({ item }) => (
                <MessageBubble message={item} onOpenArtifact={setArtifact} />
              )}
              onContentSizeChange={() => {
                if (isRunning) listRef.current?.scrollToEnd({ animated: false });
              }}
            />
          )}

          {/* 2-Row Claude-Mobile Composer */}
          <View style={styles.composerWrap}>
            <View style={styles.composerCard}>
              <TextInput
                value={draft}
                onChangeText={setDraft}
                placeholder={`Message ${activeModelLabel}…`}
                placeholderTextColor={colors.muted}
                multiline
                maxLength={16000}
                style={styles.promptInput}
              />

              <View style={styles.toolRow}>
                <TouchableOpacity
                  style={[styles.pill, thinking !== 'none' && styles.pillActive]}
                  onPress={() => {
                    Haptics.selectionAsync();
                    setSheet('thinking');
                  }}
                >
                  <Ionicons name="bulb-outline" size={13} color={colors.primaryBright} />
                  <Text style={styles.pillTxt}>
                    Thinking: {thinking === 'none' ? 'Off' : thinking}
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[styles.pill, webSearch !== 'off' && styles.pillActive]}
                  onPress={() => {
                    Haptics.selectionAsync();
                    setSheet('web');
                  }}
                >
                  <Ionicons name="globe-outline" size={13} color={colors.primaryBright} />
                  <Text style={styles.pillTxt}>Web: {webSearch}</Text>
                </TouchableOpacity>
              </View>

              <View style={styles.actionRow}>
                <TouchableOpacity
                  style={styles.modelPill}
                  onPress={() => {
                    Haptics.selectionAsync();
                    setSheet('model');
                  }}
                >
                  <View style={styles.modelDot} />
                  <Text style={styles.modelTxt} numberOfLines={1}>
                    {activeModelLabel}
                  </Text>
                  <Ionicons name="chevron-down" size={14} color={colors.muted} />
                </TouchableOpacity>

                {isRunning ? (
                  <TouchableOpacity style={styles.stopBtn} onPress={handleStop}>
                    <Ionicons name="stop" size={16} color={colors.white} />
                  </TouchableOpacity>
                ) : (
                  <TouchableOpacity
                    style={[styles.sendBtn, !draft.trim() && { opacity: 0.45 }]}
                    disabled={!draft.trim()}
                    onPress={() => handleSend()}
                  >
                    <Ionicons name="arrow-up" size={18} color={colors.white} />
                  </TouchableOpacity>
                )}
              </View>
            </View>
          </View>
        </KeyboardAvoidingView>
      )}

      <DrawerModal
        visible={drawerOpen}
        activeView={activeView}
        sessions={sessions}
        activeSessionId={activeSession?.id || null}
        connected={connected}
        user={user}
        onClose={() => setDrawerOpen(false)}
        onNewChat={() => createNewChat()}
        onSelectView={setActiveView}
        onSelectSession={selectSession}
        onDeleteSession={deleteSession}
      />

      <PickerSheet
        visible={sheet === 'model'}
        title="Model & Orchestrator"
        subtitle="Local + Subscriptions"
        options={modelOptions}
        selectedId={activeSession?.mode || 'auto'}
        onSelect={handleSelectMode}
        onClose={() => setSheet(null)}
      />
      <PickerSheet
        visible={sheet === 'thinking'}
        title="Extended Thinking"
        subtitle="Reasoning"
        options={THINKING_OPTIONS}
        selectedId={thinking}
        onSelect={(id) => setThinking(id as ThinkingMode)}
        onClose={() => setSheet(null)}
      />
      <PickerSheet
        visible={sheet === 'web'}
        title="Web Search"
        subtitle="Live Sources"
        options={WEB_OPTIONS}
        selectedId={webSearch}
        onSelect={(id) => setWebSearch(id as WebSearchMode)}
        onClose={() => setSheet(null)}
      />

      <ArtifactModal artifact={artifact} onClose={() => setArtifact(null)} />
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <VireliaApp />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  bootWrap: {
    flex: 1,
    backgroundColor: colors.bg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  root: { flex: 1, backgroundColor: colors.bg },
  topbar: {
    height: 52,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
    backgroundColor: colors.sheet,
  },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topTitle: {
    flex: 1,
    color: colors.ink,
    fontSize: 16,
    fontWeight: '600',
    marginHorizontal: 8,
  },
  topRight: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  welcomeWrap: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 18,
  },
  welcomeTitle: {
    color: colors.ink,
    fontSize: 25,
    fontWeight: '600',
    marginTop: 12,
    textAlign: 'center',
  },
  welcomeSub: {
    color: colors.muted,
    fontSize: 13.5,
    marginTop: 6,
    marginBottom: 22,
    textAlign: 'center',
  },
  starters: { width: '100%', gap: 9 },
  starterCard: {
    backgroundColor: colors.sheet,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radius.md,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  starterTitle: { color: colors.ink, fontSize: 14, fontWeight: '600' },
  starterDesc: { color: colors.muted, fontSize: 12.5, marginTop: 3 },
  msgList: { padding: 16, paddingBottom: 24 },
  composerWrap: {
    paddingHorizontal: 10,
    paddingTop: 6,
    paddingBottom: 8,
    backgroundColor: colors.bg,
  },
  composerCard: {
    backgroundColor: colors.sheet,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 20,
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 10,
    gap: 8,
  },
  promptInput: {
    color: colors.ink,
    fontSize: 15.5,
    maxHeight: 130,
    minHeight: 36,
    paddingHorizontal: 4,
  },
  toolRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  pillActive: {
    backgroundColor: colors.primaryTint,
    borderColor: colors.primaryBorder,
  },
  pillTxt: { color: colors.inkSoft, fontSize: 12, fontWeight: '500' },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  modelPill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.pill,
    paddingHorizontal: 12,
    height: 36,
  },
  modelDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: colors.primary,
  },
  modelTxt: { color: colors.ink, fontSize: 13.5, fontWeight: '600', flex: 1 },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stopBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#5b3fa6',
    borderWidth: 1,
    borderColor: colors.primaryBright,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

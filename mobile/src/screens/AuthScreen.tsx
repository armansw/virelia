import React, { useState } from 'react';
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { colors, radius } from '../theme';
import {
  extractTokenFromInput,
  normalizeServerUrl,
  VireliaClient,
} from '../api';
import type { StoredCredentials, UserProfile } from '../types';

interface Props {
  initialServerUrl?: string;
  onAuthenticated: (creds: StoredCredentials, user: UserProfile) => void;
}

export function AuthScreen({ initialServerUrl = '', onAuthenticated }: Props) {
  const [serverUrl, setServerUrl] = useState(initialServerUrl);
  const [mode, setMode] = useState<'token' | 'password'>('token');
  const [credential, setCredential] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleSignIn = async () => {
    setError('');
    let targetUrl = normalizeServerUrl(serverUrl);
    let token = '';
    let password = '';
    let loginTicket = '';

    if (mode === 'token') {
      const parsed = extractTokenFromInput(credential);
      if (parsed.serverUrl) {
        targetUrl = parsed.serverUrl;
        setServerUrl(parsed.serverUrl);
      }
      token = parsed.token;
      loginTicket = parsed.loginTicket || '';
    } else {
      password = credential.trim();
    }

    if (!targetUrl) {
      setError('Enter your Virelia server URL (or paste a full login link).');
      return;
    }
    if (!token && !password && !loginTicket) {
      setError(mode === 'token' ? 'Paste your login token or 1-click URL.' : 'Enter your admin passphrase.');
      return;
    }

    setLoading(true);
    try {
      const res = await VireliaClient.authenticate(
        targetUrl,
        mode === 'token' ? (loginTicket ? { loginTicket } : { token }) : { password },
      );
      onAuthenticated({ serverUrl: targetUrl, token: res.token }, res.user);
    } catch (err: any) {
      setError(err?.message || 'Could not connect to Virelia server.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.card}>
          <Image source={require('../../assets/icon.png')} style={styles.logo} />
          <Text style={styles.title}>Virelia</Text>
          <Text style={styles.subtitle}>
            Connect to your Virelia orchestrator to control local GPU models &amp; cloud AI subscriptions natively.
          </Text>

          <Text style={styles.label}>Server URL</Text>
          <TextInput
            value={serverUrl}
            onChangeText={setServerUrl}
            placeholder="https://your-virelia-server.example"
            placeholderTextColor={colors.muted}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            style={styles.input}
          />

          <View style={styles.segRow}>
            <TouchableOpacity
              style={[styles.segBtn, mode === 'token' && styles.segActive]}
              onPress={() => {
                setMode('token');
                setCredential('');
                setError('');
              }}
            >
              <Text style={[styles.segTxt, mode === 'token' && styles.segTxtActive]}>
                Login Link / Token
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.segBtn, mode === 'password' && styles.segActive]}
              onPress={() => {
                setMode('password');
                setCredential('');
                setError('');
              }}
            >
              <Text style={[styles.segTxt, mode === 'password' && styles.segTxtActive]}>
                Passphrase
              </Text>
            </TouchableOpacity>
          </View>

          <Text style={styles.label}>
            {mode === 'token' ? 'One-click Login URL or Token' : 'Admin Passphrase'}
          </Text>
          <TextInput
            value={credential}
            onChangeText={setCredential}
            placeholder={
              mode === 'token'
                ? 'Paste https://.../#login=... or raw token'
                : 'Enter VIRELIA_ADMIN_PASSWORD'
            }
            placeholderTextColor={colors.muted}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry={mode === 'password'}
            style={styles.input}
          />

          {!!error && <Text style={styles.error}>{error}</Text>}

          <TouchableOpacity
            style={[styles.btn, loading && { opacity: 0.7 }]}
            disabled={loading}
            onPress={handleSignIn}
          >
            {loading ? (
              <ActivityIndicator color={colors.white} />
            ) : (
              <Text style={styles.btnTxt}>Connect to Virelia</Text>
            )}
          </TouchableOpacity>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  scroll: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: 20,
  },
  card: {
    backgroundColor: colors.sheet,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 22,
    padding: 22,
  },
  logo: {
    width: 64,
    height: 64,
    borderRadius: 16,
    alignSelf: 'center',
    marginBottom: 14,
  },
  title: {
    color: colors.ink,
    fontSize: 26,
    fontWeight: '700',
    textAlign: 'center',
  },
  subtitle: {
    color: colors.muted,
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: 'center',
    marginTop: 6,
    marginBottom: 20,
  },
  label: {
    color: colors.inkSoft,
    fontSize: 12.5,
    fontWeight: '600',
    marginBottom: 6,
    marginTop: 8,
  },
  input: {
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.sm,
    color: colors.ink,
    fontSize: 14.5,
    paddingHorizontal: 13,
    height: 46,
    marginBottom: 8,
  },
  segRow: {
    flexDirection: 'row',
    backgroundColor: colors.bg,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    padding: 3,
    marginVertical: 8,
  },
  segBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: 'center',
  },
  segActive: { backgroundColor: colors.surface2 },
  segTxt: { color: colors.muted, fontSize: 13, fontWeight: '500' },
  segTxtActive: { color: colors.ink, fontWeight: '600' },
  error: {
    color: colors.err,
    fontSize: 13,
    marginTop: 4,
    marginBottom: 8,
  },
  btn: {
    backgroundColor: colors.primary,
    borderRadius: 12,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 10,
  },
  btnTxt: { color: colors.white, fontSize: 15.5, fontWeight: '600' },
});

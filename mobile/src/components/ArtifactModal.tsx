import React, { useState } from 'react';
import {
  Modal,
  SafeAreaView,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { WebView } from 'react-native-webview';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../theme';
import type { ArtifactItem } from '../types';

interface Props {
  artifact: ArtifactItem | null;
  onClose: () => void;
}

export function ArtifactModal({ artifact, onClose }: Props) {
  const canPreview = Boolean(artifact && ['html', 'htm', 'svg'].includes(artifact.lang));
  const [tab, setTab] = useState<'preview' | 'code'>(canPreview ? 'preview' : 'code');
  const [copied, setCopied] = useState(false);

  if (!artifact) return null;

  const htmlSource =
    artifact.lang === 'svg'
      ? `<!doctype html><html><body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#110d19">${artifact.code}</body></html>`
      : artifact.code;

  return (
    <Modal visible={Boolean(artifact)} animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={styles.root}>
        <View style={styles.head}>
          <View style={styles.titleRow}>
            <Ionicons name="sparkles" size={16} color={colors.primary} />
            <Text style={styles.title} numberOfLines={1}>
              {artifact.title}
            </Text>
          </View>
          <View style={styles.actions}>
            {canPreview && (
              <View style={styles.seg}>
                <TouchableOpacity
                  style={[styles.segBtn, tab === 'preview' && styles.segActive]}
                  onPress={() => setTab('preview')}
                >
                  <Text style={[styles.segTxt, tab === 'preview' && styles.segTxtActive]}>
                    Preview
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.segBtn, tab === 'code' && styles.segActive]}
                  onPress={() => setTab('code')}
                >
                  <Text style={[styles.segTxt, tab === 'code' && styles.segTxtActive]}>
                    Code
                  </Text>
                </TouchableOpacity>
              </View>
            )}
            <TouchableOpacity
              style={styles.iconBtn}
              onPress={async () => {
                await Clipboard.setStringAsync(artifact.code);
                Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              <Ionicons
                name={copied ? 'checkmark' : 'copy-outline'}
                size={18}
                color={copied ? colors.ok : colors.inkSoft}
              />
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.iconBtn}
              onPress={() => Share.share({ message: artifact.code, title: artifact.title })}
            >
              <Ionicons name="share-outline" size={18} color={colors.inkSoft} />
            </TouchableOpacity>
            <TouchableOpacity style={styles.iconBtn} onPress={onClose}>
              <Ionicons name="close" size={20} color={colors.ink} />
            </TouchableOpacity>
          </View>
        </View>

        {canPreview && tab === 'preview' ? (
          <WebView
            originWhitelist={['*']}
            source={{ html: htmlSource }}
            style={styles.webview}
            javaScriptEnabled
          />
        ) : (
          <ScrollView style={styles.codeScroll} horizontal={false}>
            <Text style={styles.code} selectable>
              {artifact.code}
            </Text>
          </ScrollView>
        )}
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    backgroundColor: colors.sheet,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, marginRight: 8 },
  title: { color: colors.ink, fontSize: 14.5, fontWeight: '600', flex: 1 },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  seg: {
    flexDirection: 'row',
    backgroundColor: colors.bg,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 2,
  },
  segBtn: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  segActive: { backgroundColor: colors.surface2 },
  segTxt: { color: colors.muted, fontSize: 12 },
  segTxtActive: { color: colors.ink, fontWeight: '600' },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  webview: { flex: 1, backgroundColor: '#ffffff' },
  codeScroll: { flex: 1, backgroundColor: colors.codeBg },
  code: {
    color: colors.ink,
    fontFamily: 'monospace',
    fontSize: 12.5,
    lineHeight: 19,
    padding: 16,
  },
});

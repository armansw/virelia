import React from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../theme';

export interface SheetOption {
  id: string;
  title: string;
  subtitle?: string;
  badge?: string;
  group?: string;
  disabled?: boolean;
}

interface Props {
  visible: boolean;
  title: string;
  subtitle?: string;
  options: SheetOption[];
  selectedId: string;
  onSelect: (id: string) => void;
  onClose: () => void;
}

export function PickerSheet({
  visible,
  title,
  subtitle,
  options,
  selectedId,
  onSelect,
  onClose,
}: Props) {
  let lastGroup = '';

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={(e) => e.stopPropagation()}>
          <View style={styles.handle} />
          <View style={styles.head}>
            <Text style={styles.title}>{title}</Text>
            {!!subtitle && <Text style={styles.subtitle}>{subtitle}</Text>}
          </View>
          <ScrollView style={styles.list} contentContainerStyle={{ paddingBottom: 24 }}>
            {options.map((opt) => {
              const showGroup = opt.group && opt.group !== lastGroup;
              if (opt.group) lastGroup = opt.group;
              const active = opt.id === selectedId;
              return (
                <View key={opt.id}>
                  {showGroup && <Text style={styles.groupLabel}>{opt.group}</Text>}
                  <TouchableOpacity
                    disabled={opt.disabled}
                    style={[
                      styles.row,
                      active && styles.rowActive,
                      opt.disabled && { opacity: 0.45 },
                    ]}
                    onPress={() => {
                      Haptics.selectionAsync();
                      onSelect(opt.id);
                      onClose();
                    }}
                  >
                    <View style={{ flex: 1 }}>
                      <View style={styles.rowTop}>
                        <Text style={styles.rowTitle}>{opt.title}</Text>
                        {!!opt.badge && (
                          <View style={styles.badge}>
                            <Text style={styles.badgeText}>{opt.badge}</Text>
                          </View>
                        )}
                      </View>
                      {!!opt.subtitle && (
                        <Text style={styles.rowSub} numberOfLines={1}>
                          {opt.subtitle}
                        </Text>
                      )}
                    </View>
                    {active && (
                      <Ionicons name="checkmark-circle" size={20} color={colors.primaryBright} />
                    )}
                  </TouchableOpacity>
                </View>
              );
            })}
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(6, 4, 12, 0.72)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: colors.sheet,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: 1,
    borderColor: colors.border,
    maxHeight: '76%',
    paddingHorizontal: 14,
    paddingTop: 10,
  },
  handle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.border,
    alignSelf: 'center',
    marginBottom: 12,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 6,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  title: { color: colors.ink, fontSize: 16, fontWeight: '600' },
  subtitle: { color: colors.muted, fontSize: 12 },
  list: { marginTop: 6 },
  groupLabel: {
    color: colors.muted,
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.7,
    paddingHorizontal: 8,
    paddingTop: 12,
    paddingBottom: 4,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 12,
    marginVertical: 2,
  },
  rowActive: {
    backgroundColor: colors.primaryTint,
    borderWidth: 1,
    borderColor: colors.primaryBorder,
  },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowTitle: { color: colors.ink, fontSize: 15, fontWeight: '500' },
  rowSub: { color: colors.muted, fontSize: 12.5, marginTop: 2 },
  badge: {
    backgroundColor: colors.surface2,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  badgeText: { color: colors.primaryBright, fontSize: 10.5, fontWeight: '600' },
});

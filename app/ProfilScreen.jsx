import React from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  StyleSheet,
  Image,
  Platform,
  StatusBar,
  Alert,
  Dimensions,
  TextInput,
  Pressable,
  Linking,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useAuth } from '../AuthContext';
import { TAB_BAR_HEIGHT } from './components/BottomTabBar';
import * as ImagePicker from 'expo-image-picker';
import { doc, getDoc, getFirestore } from 'firebase/firestore';
import { getCoachProfile, updateTelephone, updateAvatar, deleteCoachAccount } from '../services/firebase';
import { useFocusEffect } from '@react-navigation/native';
import { useNotifications } from '../NotificationContext';
import { useCallback } from 'react';
import * as Application from 'expo-application';
import * as Updates from 'expo-updates';

const EMAIL_CONTACT = 'hitting.contact@gmail.com';
const TELEPHONE_CONTACT = '07 49 36 84 62';

export default function ProfilScreen({ navigation }) {
  const { refreshNotifCount } = useNotifications();

 useFocusEffect(
    useCallback(() => {
      refreshNotifCount();
    }, [])
  );
  const [avatar, setAvatar] = React.useState(null);
  const [profile, setProfile] = React.useState(null);
  const [loading, setLoading] = React.useState(true);
  const [showVersionDetails, setShowVersionDetails] = React.useState(false);
  const [editTelephone, setEditTelephone] = React.useState('');
  const { logout, user, loadingAuth } = useAuth();
  const updateId = Updates.updateId ?? 'Build natif (pas d\'update OTA)';
  const runtimeVersion = Updates.runtimeVersion ?? '—';
const channel = Updates.channel ?? '—';

  const handleLogout = () => {
    Alert.alert(
      "Déconnexion",
      "Êtes-vous sûr de vouloir vous déconnecter ?",
      [
        { text: "Annuler", style: "cancel" },
        {
          text: "Se déconnecter",
          style: "destructive",
          onPress: () => logout()
        }
      ]
    );
  };

  const handleChangePhoto = () => {
    Alert.alert(
      "Modifier la photo de profil",
      "Sélectionnez une option :",
      [
        { text: "Prendre une photo 📷", onPress: handleTakePhoto },
        { text: "Choisir depuis la bibliothèque 🖼️", onPress: handlePickImage },
        { text: "Utiliser un modèle prédéfini ✨", onPress: handleShowPresets },
        { text: "Annuler", style: "cancel" }
      ]
    );
  };

  const handlePickImage = async () => {
    try {
      const permissionResult = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permissionResult.granted) {
        Alert.alert("Permission requise", "Vous devez autoriser l'accès à vos photos.");
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.8,
      });
      if (!result.canceled) {
        setAvatar(result.assets[0].uri);
        const avatarResult = await updateAvatar(user.uid, result.assets[0].uri);
        if (!avatarResult.success) Alert.alert('Erreur', 'Impossible de sauvegarder la photo');
      }
    } catch (error) {
      Alert.alert("Erreur", "Une erreur est survenue lors de la sélection de l'image.");
    }
  };

  const handleTakePhoto = async () => {
    try {
      const permissionResult = await ImagePicker.requestCameraPermissionsAsync();
      if (!permissionResult.granted) {
        Alert.alert("Permission requise", "Vous devez autoriser l'accès à l'appareil photo.");
        return;
      }
      const result = await ImagePicker.launchCameraAsync({
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.8,
      });
      if (!result.canceled) {
        setAvatar(result.assets[0].uri);
        const avatarResult = await updateAvatar(user.uid, result.assets[0].uri);
        if (!avatarResult.success) Alert.alert('Erreur', 'Impossible de sauvegarder la photo');
      }
    } catch (error) {
      Alert.alert("Erreur", "Une erreur est survenue lors de l'accès à l'appareil photo.");
    }
  };

  const handleShowPresets = () => {
    Alert.alert(
      "Modèles de profil",
      "Sélectionnez un modèle :",
      [
        {
          text: "Profil Sportive 👩",
          onPress: () => setAvatar('https://images.unsplash.com/photo-1548690312-e3b507d8c110?w=150&h=150&fit=crop&crop=face')
        },
        {
          text: "Profil Sportif 👨",
          onPress: () => setAvatar('https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=150&h=150&fit=crop&crop=face')
        },
        {
          text: "Profil Classique ✨",
          onPress: () => setAvatar('https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150&h=150&fit=crop&crop=face')
        },
        { text: "Annuler", style: "cancel" }
      ]
    );
  };

  const handleSaveTelephone = async () => {
    const result = await updateTelephone(user.uid, editTelephone);
    if (!result.success) Alert.alert('Erreur', 'Impossible de mettre à jour le téléphone');
  };

  // Le changement d'adresse se fait par nous, sur demande par e-mail
  // (changerEmailCoach reste fermé côté serveur).
  const handleEcrireChangementEmail = async () => {
    const nomClub = profile?.clubName || profile?.nomClub || '';
    const corps = [
      'Bonjour,',
      '',
      "Je souhaite changer l'adresse e-mail de mon compte Hitting.",
      '',
      `Adresse actuelle : ${user?.email || ''}`,
      `Club : ${nomClub}`,
      'Nouvelle adresse : ',
    ].join('\n');
    const url = `mailto:${EMAIL_CONTACT}?subject=${encodeURIComponent("Changement d'adresse e-mail")}&body=${encodeURIComponent(corps)}`;
    try {
      await Linking.openURL(url);
    } catch (error) {
      // Aucune application de messagerie disponible
      Alert.alert(
        'Aucune application de messagerie',
        `Écrivez-nous à ${EMAIL_CONTACT} en indiquant votre adresse actuelle, votre club et la nouvelle adresse souhaitée.`,
        [
          { text: 'Fermer', style: 'cancel' },
          {
            text: "Copier l'adresse",
            onPress: async () => {
              await Clipboard.setStringAsync(EMAIL_CONTACT);
              Alert.alert('Adresse copiée', `${EMAIL_CONTACT} a été copiée dans le presse-papiers.`);
            },
          },
        ]
      );
    }
  };

  const handleChangerEmail = () => {
    Alert.alert(
      "Changer d'adresse e-mail",
      "Pour changer l'adresse de votre compte, écrivez-nous : nous le faisons pour vous sous 48 h.",
      [
        { text: 'Annuler', style: 'cancel' },
        { text: 'Nous écrire', onPress: handleEcrireChangementEmail },
      ]
    );
  };

  // Encadré « Contact » : si rien ne peut ouvrir le lien, on affiche la valeur à copier
  const ouvrirContact = async (url, titreEchec, valeur) => {
    try {
      await Linking.openURL(url);
    } catch (error) {
      Alert.alert(titreEchec, valeur, [
        { text: 'Fermer', style: 'cancel' },
        { text: 'Copier', onPress: () => Clipboard.setStringAsync(valeur) },
      ]);
    }
  };

  React.useEffect(() => {
    if (loadingAuth) return;
    if (!user) {
      navigation.replace('Login');
      return;
    }

    const fetchProfile = async () => {
      try {
        const db = getFirestore();
        const docRef = doc(db, 'coaches', user.uid);
        const snapshot = await getDoc(docRef);
        if (!snapshot.exists()) return;

        const firestoreData = snapshot.data();
        const airtableData = await getCoachProfile();

        const merged = {
          ...firestoreData,
          firstName: firestoreData.firstName || airtableData.profile?.prenom || '',
          lastName: firestoreData.lastName || airtableData.profile?.nom || '',
          adresse: airtableData.success ? airtableData.profile?.adresse : '',
          affiliation: airtableData.success ? airtableData.profile?.affiliation : '',
          nomClub: airtableData.success ? airtableData.profile?.nomClub : firestoreData.clubName,
        };

        setProfile(merged);
        setEditTelephone(merged.telephone || '');
        if (merged.avatarUrl) setAvatar(merged.avatarUrl);

      } catch (error) {
        console.error('❌ Erreur fetchProfile:', error);
      } finally {
        setLoading(false);
      }
    };

    fetchProfile();
  }, [user, loadingAuth]);

  const appVersion = Application.nativeApplicationVersion ?? '—';
  const buildNumber = Application.nativeBuildVersion ?? '—';

  return (
    <View style={styles.container}>
      <StatusBar barStyle="dark-content" backgroundColor="#FAF9F6" />

      <View style={styles.header}>
        <Text style={styles.headerTitle}>Mon Compte</Text>
      </View>

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
      >
        <View style={styles.profileCard}>
          <View style={styles.avatarContainer}>
            <Image source={{ uri: avatar }} style={styles.avatar} />
            <TouchableOpacity
              activeOpacity={0.8}
              onPress={handleChangePhoto}
              style={styles.avatarEditBadge}
            >
              <Text style={styles.avatarEditIcon}>✏️</Text>
            </TouchableOpacity>
          </View>
          <Text style={styles.coachName}>
            {profile ? `${profile.firstName || ''} ${profile.lastName || ''}`.trim() : 'Chargement...'}
          </Text>
          <Text style={styles.clubName}>
            {profile?.clubName || profile?.nomClub || ''}
          </Text>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>INFORMATIONS PERSONNELLES</Text>

          <View style={[styles.infoItem, styles.emailItem]}>
            <Text style={styles.infoLabel}>E-mail</Text>
            <Text style={styles.infoValue} numberOfLines={1}>{user?.email || '—'}</Text>
          </View>
          <Pressable
            onPress={handleChangerEmail}
            style={({ pressed }) => [styles.emailChangeLink, pressed && { opacity: 0.5 }]}
            accessibilityRole="button"
            accessibilityLabel="Changer d'adresse e-mail"
            accessibilityHint="Explique comment nous demander le changement d'adresse"
          >
            <Text style={styles.emailChangeLinkTxt}>Changer d'adresse e-mail</Text>
          </Pressable>

          <View style={styles.infoItem}>
            <Text style={styles.infoLabel}>Téléphone</Text>
            <TextInput
              style={styles.infoValueInput}
              value={editTelephone}
              onChangeText={setEditTelephone}
              onBlur={handleSaveTelephone}
              keyboardType="phone-pad"
            />
          </View>

          <View style={styles.infoItem}>
            <Text style={styles.infoLabel}>Fonction</Text>
            <Text style={styles.infoValue}>Entraîneur Principal</Text>
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>MON CLUB</Text>

          <View style={styles.infoItem}>
            <Text style={styles.infoLabel}>Nom du Club</Text>
            <Text style={styles.infoValue}>{profile?.clubName || profile?.nomClub || '—'}</Text>
          </View>

          <View style={styles.infoItem}>
            <Text style={styles.infoLabel}>Adresse de la salle</Text>
            <Text style={styles.infoValue}>{profile?.adresse || '—'}</Text>
          </View>

          <View style={styles.infoItem}>
            <Text style={styles.infoLabel}>Numéro d'affiliation</Text>
            <Text style={styles.infoValue}>{profile?.affiliation || '—'}</Text>
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>CONTACT</Text>
          <Text style={styles.contactPhrase}>Une question ou un souci ? Écrivez-nous ou appelez-nous.</Text>

          <TouchableOpacity
            activeOpacity={0.7}
            onPress={() => ouvrirContact(`mailto:${EMAIL_CONTACT}`, "Impossible d'ouvrir la messagerie", EMAIL_CONTACT)}
            style={[styles.infoItem, styles.contactItem]}
            accessibilityRole="button"
            accessibilityLabel={`Écrire à ${EMAIL_CONTACT}`}
          >
            <Text style={styles.infoLabel}>E-mail</Text>
            <Text style={[styles.infoValue, styles.contactValue]}>{EMAIL_CONTACT}</Text>
            <Text style={styles.chevron}>›</Text>
          </TouchableOpacity>

          <TouchableOpacity
            activeOpacity={0.7}
            onPress={() => ouvrirContact(`tel:${TELEPHONE_CONTACT.replace(/\s/g, '')}`, "Impossible de lancer l'appel", TELEPHONE_CONTACT)}
            style={[styles.infoItem, styles.contactItem]}
            accessibilityRole="button"
            accessibilityLabel={`Appeler le ${TELEPHONE_CONTACT}`}
          >
            <Text style={styles.infoLabel}>Téléphone</Text>
            <Text style={[styles.infoValue, styles.contactValue]}>{TELEPHONE_CONTACT}</Text>
            <Text style={styles.chevron}>›</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>LÉGAL</Text>

          <TouchableOpacity
            activeOpacity={0.7}
            onPress={() => navigation.navigate('PolitiqueConfidentialite')}
            style={[styles.infoItem, styles.clickableItem]}
          >
            <Text style={styles.infoLabel}>Politique de confidentialité</Text>
            <Text style={styles.chevron}>›</Text>
          </TouchableOpacity>

          <TouchableOpacity
            activeOpacity={0.7}
            onPress={() => navigation.navigate('MentionsLegales')}
            style={[styles.infoItem, styles.clickableItem]}
          >
            <Text style={styles.infoLabel}>Mentions légales</Text>
            <Text style={styles.chevron}>›</Text>
          </TouchableOpacity>

          <TouchableOpacity
            activeOpacity={0.7}
            onPress={() => navigation.navigate('CGU')}
            style={[styles.infoItem, styles.clickableItem]}
          >
            <Text style={styles.infoLabel}>Conditions générales d'utilisation</Text>
            <Text style={styles.chevron}>›</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>COMPTE</Text>

        <TouchableOpacity
          activeOpacity={0.8}
          style={styles.logoutBtn}
          onPress={handleLogout}
        >
          <Text style={styles.logoutBtnTxt}>Se déconnecter</Text>
        </TouchableOpacity>

         <TouchableOpacity
  activeOpacity={0.7}
  style={[styles.infoItem, styles.clickableItem]}
  onPress={() => {
    Alert.alert(
      'Supprimer mon compte',
      'Cette action est irréversible. Tous vos données et boxeurs associés seront supprimés.',
      [
        { text: 'Annuler', style: 'cancel' },
        {
          text: 'Supprimer',
          style: 'destructive',
          onPress: async () => {
            const result = await deleteCoachAccount();
            if (!result.success) {
              Alert.alert('Erreur', result.error);
            }
          }
        }
      ]
    );
  }}
>
  <Text style={[styles.infoLabel, { color: '#FF3B30' }]}>Supprimer mon compte</Text>
  <Text style={styles.chevron}>›</Text>
  </TouchableOpacity>
          </View>

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>VERSION</Text>
          {/* Appui long, sans retour visuel : affiche / masque les détails techniques */}
          <Pressable
            style={styles.infoItem}
            onLongPress={() => setShowVersionDetails((v) => !v)}
          >
            <Text style={styles.infoLabel}>Version app</Text>
            <Text style={styles.infoValue}>{appVersion} ({buildNumber})</Text>
          </Pressable>
          {showVersionDetails && (
            <>
              <View style={styles.infoItem}>
                <Text style={styles.infoLabel}>Update ID</Text>
                <Text style={styles.infoValue} numberOfLines={1}>{updateId}</Text>
              </View>
              <View style={styles.infoItem}>
                <Text style={styles.infoLabel}>Runtime</Text>
                <Text style={styles.infoValue}>{runtimeVersion}</Text>
              </View>
              <View style={styles.infoItem}>
                <Text style={styles.infoLabel}>Canal</Text>
                <Text style={styles.infoValue}>{channel}</Text>
              </View>
            </>
          )}
        </View>

      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#FAF9F6' },
  header: {
    paddingTop: Platform.OS === 'ios' ? 56 : (StatusBar.currentHeight ?? 24) + 16,
    paddingHorizontal: 20,
    paddingBottom: 16,
    backgroundColor: '#FAF9F6',
    borderBottomWidth: 0.5,
    borderBottomColor: '#E5E5EA',
    alignItems: 'center',
  },
  headerTitle: { fontSize: 18, fontWeight: '800', color: '#1C1C1E', letterSpacing: -0.3 },
  scrollContent: { paddingHorizontal: 18, paddingTop: 18, paddingBottom: TAB_BAR_HEIGHT + 20 },
  profileCard: {
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    paddingVertical: 24,
    paddingHorizontal: 16,
    marginBottom: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 8,
    elevation: 3,
    borderWidth: 0.5,
    borderColor: '#E5E5EA',
  },
  avatarContainer: { position: 'relative', width: 90, height: 90, marginBottom: 12 },
  avatar: { width: 90, height: 90, borderRadius: 45, backgroundColor: '#E0E0E0' },
  avatarEditBadge: {
    position: 'absolute',
    bottom: 0,
    right: 0,
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#007AFF',
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 2,
    borderColor: '#FFFFFF',
  },
  avatarEditIcon: { fontSize: 12, color: '#FFFFFF' },
  coachName: { fontSize: 20, fontWeight: '800', color: '#1C1C1E', marginBottom: 4 },
  clubName: { fontSize: 13, fontWeight: '600', color: '#8E8E93' },
  section: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    paddingHorizontal: 16,
    paddingVertical: 14,
    marginBottom: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 8,
    elevation: 3,
    borderWidth: 0.5,
    borderColor: '#E5E5EA',
  },
  sectionTitle: { fontSize: 11, fontWeight: '800', color: '#8E8E93', letterSpacing: 0.5, marginBottom: 12 },
  infoItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: 0.5,
    borderBottomColor: '#F2F2F7',
  },
  clickableItem: { borderBottomWidth: 0.5 },
infoLabel: { fontSize: 14, fontWeight: '700', color: '#1C1C1E', flexShrink: 0 },
infoValue: {
  fontSize: 14,
  color: '#8E8E93',
  fontWeight: '500',
  flex: 1,
  textAlign: 'right',
  marginLeft: 8,
},
  infoValueInput: {
    fontSize: 14,
    color: '#8E8E93',
    fontWeight: '500',
    textAlign: 'right',
    flex: 1,
    marginLeft: 8,
  },
  emailItem: { borderBottomWidth: 0, paddingBottom: 0 },
  // Zone tactile de 44 pt minimum (recommandation Apple)
  emailChangeLink: {
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'flex-end',
    borderBottomWidth: 0.5,
    borderBottomColor: '#F2F2F7',
  },
  emailChangeLinkTxt: { fontSize: 13, fontWeight: '600', color: '#007AFF' },
  contactPhrase: { fontSize: 13, fontWeight: '500', color: '#8E8E93', lineHeight: 18 },
  contactItem: { minHeight: 44 },
  contactValue: { color: '#007AFF', marginRight: 8 },
  chevron: { fontSize: 18, color: '#C7C7CC', fontWeight: '600' },
  logoutBtn: {
    backgroundColor: '#FF3B30',
    height: 50,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 10,
    shadowColor: '#FF3B30',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.15,
    shadowRadius: 6,
    elevation: 4,
  },
  logoutBtnTxt: { color: '#FFFFFF', fontSize: 15, fontWeight: '800' },
});
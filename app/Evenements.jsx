import React, { useState, useRef, useCallback, useEffect } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity, StyleSheet, Image,
  TextInput, Platform, StatusBar, Dimensions, Animated,
  Modal, TouchableWithoutFeedback, KeyboardAvoidingView, Alert, ActivityIndicator,
  Keyboard,
} from 'react-native';
import { TAB_BAR_HEIGHT } from './components/BottomTabBar';
import useGlissementFermeture from './components/useGlissementFermeture';
import { getAuth } from 'firebase/auth';
import DateTimePicker from '@react-native-community/datetimepicker';
import * as ImagePicker from 'expo-image-picker';

// Même limite et même message que le serveur (functions/imagesRecues.js)
const TAILLE_MAX_AFFICHE = 8 * 1024 * 1024;
const MESSAGE_AFFICHE_TROP_LOURDE = "Cette image est trop lourde (8 Mo au maximum). Choisissez une autre image.";

// Taille décodée d'un base64, sans le décoder (3 octets pour 4 caractères)
function tailleDecodee(base64) {
  const brut = String(base64).replace(/\s+/g, '');
  return Math.floor((brut.length * 3) / 4) - (brut.endsWith('==') ? 2 : brut.endsWith('=') ? 1 : 0);
}

const { width, height: SCREEN_HEIGHT } = Dimensions.get('window');
const BOTTOM_SHEET_MAX_HEIGHT = SCREEN_HEIGHT * 0.70;
const SAFE_AREA_TOP = Platform.OS === 'ios' ? 44 : (StatusBar.currentHeight ?? 24);

// ─────────────────────────────────────────────
// CARTE ÉVÉNEMENT
// ─────────────────────────────────────────────
function EventCard({ event, onPress }) {
  return (
    <TouchableOpacity activeOpacity={0.9} onPress={onPress} style={[styles.card, event.isPast && styles.cardPast]}>
      <View style={[styles.cardHeader, event.isPast && styles.cardHeaderPast]}>
        <View style={[styles.dateBadge, event.isPast && styles.dateBadgePast]}>
          <Text style={[styles.dateDay, event.isPast && styles.dateTxtPast]}>{event.jour}</Text>
          <Text style={[styles.dateMonth, event.isPast && styles.dateTxtPast]}>{event.mois}</Text>
        </View>
        <Text style={styles.calendarIcon}>📅</Text>
        <View style={[styles.statusBadge, event.isPast && styles.statusBadgePast]}>
          <Text style={[styles.statusText, event.isPast && styles.statusTextPast]}>
            {event.isPast ? 'Passé' : (event.status || event.statut)}
          </Text>
        </View>
      </View>
      <View style={styles.cardBody}>
        <Text style={styles.cardTitle}>{event.titre}</Text>
        <Text style={styles.cardSub}>{event.dateText || event.dateFormatee}</Text>
        <Text style={styles.cardSub}>{event.salle || event.adresse}</Text>
      </View>
      <View style={styles.divider} />
      <View style={styles.cardFooter}>
        <Text style={styles.clubName}>{event.club || ''}</Text>
        {event.prix ? (
          <View style={styles.priceBadge}>
            <Text style={styles.priceText}>{event.prix}</Text>
          </View>
        ) : null}
      </View>
    </TouchableOpacity>
  );
}

// ─────────────────────────────────────────────
// BOTTOM SHEET DÉTAILS
// ─────────────────────────────────────────────
// Croix de fermeture d'une feuille (modèle : choix du club, register.jsx) :
// zone d'appui de 44 × 44, dans le coin haut droit, hors de la poignée.
function CroixFermer({ onPress }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      style={croix.zone}
      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
      accessibilityRole="button"
      accessibilityLabel="Fermer"
    >
      <Text style={croix.txt}>✕</Text>
    </TouchableOpacity>
  );
}

function EventDetailsBottomSheet({ visible, event, onClose }) {
  const translateY = useRef(new Animated.Value(BOTTOM_SHEET_MAX_HEIGHT)).current;

  const open = useCallback(() => {
    Animated.spring(translateY, { toValue: 0, useNativeDriver: true, bounciness: 4 }).start();
  }, [translateY]);

  const close = useCallback(() => {
    Animated.timing(translateY, { toValue: BOTTOM_SHEET_MAX_HEIGHT, duration: 250, useNativeDriver: true }).start(() => onClose());
  }, [translateY, onClose]);

  React.useEffect(() => {
    if (visible && event) { translateY.setValue(BOTTOM_SHEET_MAX_HEIGHT); open(); }
  }, [visible, event, open, translateY]);

  // Glisser pour fermer : seulement depuis la poignée (les touchers de la feuille passent)
  const panResponder = useGlissementFermeture(translateY, close, open);

  if (!visible || !event) return null;

  return (
    <Modal transparent visible={visible} animationType="none" onRequestClose={close}>
      <TouchableWithoutFeedback onPress={close}>
        <View style={bs.overlay} />
      </TouchableWithoutFeedback>
      <Animated.View style={[bs.sheet, { height: BOTTOM_SHEET_MAX_HEIGHT, transform: [{ translateY }] }]}>
        <View style={bs.handleRow} {...panResponder.panHandlers}><View style={bs.handle} /></View>
        <CroixFermer onPress={close} />
        <ScrollView showsVerticalScrollIndicator={false} bounces={false} contentContainerStyle={bs.scrollContent}>
          {(event.affiche || event.photo) ? (
            <View style={bs.posterContainer}>
              <Image source={{ uri: event.affiche || event.photo }} style={bs.posterImage} resizeMode="contain" />
            </View>
          ) : null}
          <View style={bs.detailsContainer}>
            <View style={bs.headerRow}>
              <View style={bs.statusBadge}><Text style={bs.statusText}>{event.status || event.statut}</Text></View>
              {event.prix ? <View style={bs.priceBadge}><Text style={bs.priceText}>{event.prix}</Text></View> : null}
            </View>
            <Text style={bs.title}>{event.titre}</Text>
            <View style={bs.infoRow}><Text style={bs.infoIcon}>📅</Text><Text style={bs.infoTxt}>{event.dateText || event.dateFormatee}</Text></View>
            <View style={bs.infoRow}><Text style={bs.infoIcon}>📍</Text><Text style={bs.infoTxt}>{event.salle || event.adresse}</Text></View>
            {event.club ? (
              <View style={bs.infoRow}>
                <Text style={bs.infoIcon}>🛡️</Text>
                <Text style={bs.infoTxt}>Organisé par: <Text style={{ fontWeight: '700' }}>{event.club}</Text></Text>
              </View>
            ) : null}
            {event.description ? (
              <>
                <Text style={bs.sectionTitle}>À propos de l'événement</Text>
                <Text style={bs.description}>{event.description}</Text>
              </>
            ) : null}
          </View>
        </ScrollView>
      </Animated.View>
    </Modal>
  );
}

// ─────────────────────────────────────────────
// FORMULAIRE AJOUT ÉVÉNEMENT
// ─────────────────────────────────────────────
function AddEventSheet({ visible, onClose, onAdd }) {
  const translateY = useRef(new Animated.Value(SCREEN_HEIGHT)).current;
  const keyboardOffset = useRef(new Animated.Value(0)).current;
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const FORM_SHEET_HEIGHT = SCREEN_HEIGHT * 0.5;

  const [titre, setTitre] = useState('');
  const [salle, setSalle] = useState('');
  const [prix, setPrix] = useState('');
  const [contact, setContact] = useState('');
  // Affiche choisie : { uri (aperçu), base64 (envoyé au serveur) } ou null
  const [affiche, setAffiche] = useState(null);
  const [loading, setLoading] = useState(false);
  const [dateObject, setDateObject] = useState(new Date());
  const [showPicker, setShowPicker] = useState(false);
  const [pickerMode, setPickerMode] = useState('date');

  const open = useCallback(() => {
    Animated.spring(translateY, { toValue: 0, useNativeDriver: true, bounciness: 4 }).start();
  }, [translateY]);

  const close = useCallback(() => {
    Animated.timing(translateY, { toValue: SCREEN_HEIGHT, duration: 250, useNativeDriver: true }).start(() => onClose());
  }, [translateY, onClose]);

  useEffect(() => {
    if (visible) { translateY.setValue(SCREEN_HEIGHT); open(); }
  }, [visible, open, translateY]);

  // Suivi manuel du clavier : on remonte toute la sheet au-dessus du clavier
  // pour que les champs Date/heure, Lieu, Contact… restent visibles et scrollables.
  useEffect(() => {
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvt, (e) => {
      const h = e?.endCoordinates?.height ?? 0;
      setKeyboardHeight(h);
      Animated.timing(keyboardOffset, {
        toValue: -h,
        duration: Platform.OS === 'ios' ? (e?.duration ?? 250) : 150,
        useNativeDriver: true,
      }).start();
    });
    const hideSub = Keyboard.addListener(hideEvt, (e) => {
      setKeyboardHeight(0);
      Animated.timing(keyboardOffset, {
        toValue: 0,
        duration: Platform.OS === 'ios' ? (e?.duration ?? 250) : 150,
        useNativeDriver: true,
      }).start();
    });
    return () => { showSub.remove(); hideSub.remove(); };
  }, [keyboardOffset]);

  // L'affiche est envoyée en base64 et enregistrée par le serveur (n° 16),
  // entière : pas de recadrage (allowsEditing), qui la couperait.
  // - iPhone : sans recadrage, c'est le sélecteur Photos (PHPicker) ; le mode
  //   « Compatible » lui fait convertir une photo HEIC en JPEG, puis la qualité
  //   < 1 la réencode en JPEG (un PNG reste un PNG).
  // - Android : avec une qualité < 1, le base64 est toujours un JPEG.
  // Ne pas remettre quality à 1 : l'image d'origine (HEIC) serait envoyée telle quelle.
  const pickImage = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'], quality: 0.7, base64: true,
      preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
    });
    if (result.canceled) return;
    const asset = result.assets[0];
    if (!asset.base64) {
      Alert.alert("Image illisible", "Cette image n'a pas pu être lue. Choisissez-en une autre.");
      return;
    }
    // Filet de sécurité (iPhone seulement : sur Android, mimeType décrit
    // l'original, pas le JPEG envoyé) : le serveur refuserait le HEIC.
    if (Platform.OS === 'ios' && /hei[cf]/i.test(asset.mimeType || '')) {
      Alert.alert("Format non pris en charge", "Cette image est au format HEIC. Choisissez une autre image, ou une capture d'écran de l'affiche.");
      return;
    }
    setAffiche({ uri: asset.uri, base64: asset.base64 });
  };

  const handleSubmit = async () => {
    if (!titre || !salle) return Alert.alert("Erreur", "Remplissez au moins le Titre et le Lieu.");
    // Affiche trop lourde : refusée tout de suite, sans envoi, formulaire gardé
    if (affiche && tailleDecodee(affiche.base64) > TAILLE_MAX_AFFICHE) {
      return Alert.alert("Affiche refusée", MESSAGE_AFFICHE_TROP_LOURDE);
    }
    setLoading(true);
    try {
      const auth = getAuth();
      const idToken = await auth.currentUser.getIdToken();
      const response = await fetch(
        "https://europe-west9-hitting-23de9.cloudfunctions.net/addEvenement",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${idToken}` },
          body: JSON.stringify({
            titre, dateHeure: dateObject.toISOString(), adresse: salle,
            prix: prix || null, contact: contact || "", afficheBase64: affiche ? affiche.base64 : null,
          }),
        }
      );
      if (!response.ok) {
        // Le formulaire (affiche comprise) reste rempli : il suffit de
        // corriger si besoin, puis d'appuyer de nouveau sur « Créer ».
        let corps = null;
        try { corps = await response.json(); } catch (_) { /* réponse non JSON */ }
        const code = corps && corps.code;
        if (code === 'AFFICHE_NON_ENREGISTREE') {
          Alert.alert("Affiche non enregistrée", "L'affiche n'a pas pu être enregistrée. Votre saisie est conservée : appuyez de nouveau sur « Créer » pour réessayer.");
          return;
        }
        if (code === 'IMAGE_TROP_LOURDE' || code === 'IMAGE_FORMAT') {
          Alert.alert("Affiche refusée", corps.error || "Choisissez une autre image.");
          return;
        }
        // Requête plus lourde que la limite de Cloud Functions (environ 10 Mo) :
        // 413, ou une réponse qui n'est pas du JSON, avant même notre code
        if (response.status === 413 || (corps === null && affiche)) {
          Alert.alert("Affiche refusée", MESSAGE_AFFICHE_TROP_LOURDE);
          return;
        }
        throw new Error(`Erreur serveur ${response.status}`);
      }
      Alert.alert("✅ Événement créé", "L'événement a bien été ajouté.");
      const months = ['JAN','FEV','MAR','AVR','MAI','JUN','JUL','AOU','SEP','OCT','NOV','DEC'];
      onAdd({
        id: `e_${Date.now()}`,
        titre,
        dateText: dateObject.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' }),
        dateFormatee: dateObject.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' }),
        jour: String(dateObject.getDate()).padStart(2, '0'),
        mois: months[dateObject.getMonth()],
        salle, adresse: salle, club: '', prix: prix || '',
        status: 'A venir', statut: 'A venir',
        affiche: affiche ? affiche.uri : null, photo: affiche ? affiche.uri : null,
        description: '',
      });
      setTitre(''); setSalle(''); setPrix(''); setContact('');
      setAffiche(null); setDateObject(new Date());
      close();
    } catch (error) {
      Alert.alert("Erreur", "Impossible de créer l'événement. Réessayez.");
    } finally {
      setLoading(false);
    }
  };

  if (!visible) return null;

  return (
    <Modal transparent visible={visible} animationType="none" onRequestClose={close}>
      <TouchableWithoutFeedback onPress={close}>
        <View style={bs.overlay} />
      </TouchableWithoutFeedback>

      <Animated.View style={[styles.formSheet, { height: FORM_SHEET_HEIGHT, transform: [{ translateY: Animated.add(translateY, keyboardOffset) }] }]}>
        <View style={bs.handleRow}><View style={bs.handle} /></View>
        <View style={styles.formHeader}>
          <TouchableOpacity onPress={close}><Text style={styles.formCancelTxt}>Annuler</Text></TouchableOpacity>
          <Text style={styles.formHeaderTitle}>Nouvel événement</Text>
          <TouchableOpacity onPress={handleSubmit} disabled={loading}>
            {loading ? <ActivityIndicator color="#007AFF" /> : <Text style={styles.formCreateTxt}>Créer</Text>}
          </TouchableOpacity>
        </View>

        {/* La sheet entière est déjà remontée au-dessus du clavier (keyboardOffset),
            donc KeyboardAvoidingView reste neutre pour ne pas décaler deux fois. */}
        <KeyboardAvoidingView behavior={undefined} style={{ flex: 1 }}>
          <ScrollView
            showsVerticalScrollIndicator={false}
            contentContainerStyle={[styles.formScroll, { paddingBottom: keyboardHeight > 0 ? 32 : 40 }]}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
          >
            <Text style={styles.fieldLabel}>Titre *</Text>
            <TextInput style={styles.input} placeholder="Ex: Coupe de Paris" placeholderTextColor="#A1A1A6" value={titre} onChangeText={setTitre} />
            <Text style={styles.fieldLabel}>Date et heure</Text>
            <TouchableOpacity style={styles.input} onPress={() => setShowPicker(true)}>
              <Text style={{ color: '#1C1C1E', fontSize: 15 }}>
                {dateObject.toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' })} à {dateObject.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}
              </Text>
            </TouchableOpacity>
            {showPicker && (
              <>
                {Platform.OS === 'ios' ? (
                  <>
                    <View style={styles.datePickerHeader}>
                      <TouchableOpacity onPress={() => setShowPicker(false)}>
                        <Text style={styles.datePickerDoneTxt}>Valider</Text>
                      </TouchableOpacity>
                    </View>
                    <DateTimePicker
                      value={dateObject}
                      mode="datetime"
                      display="spinner"
                      themeVariant="light"
                      locale="fr-FR"
                      style={{ height: 180 }}
                      onChange={(event, d) => {
                        setShowPicker(false);
                        if (event.type === 'dismissed') return;
                        if (d) setDateObject(d);
                      }}
                    />
                  </>
                ) : (
                  <DateTimePicker
                    value={dateObject}
                    mode={pickerMode}
                    display="default"
                    onChange={(event, d) => {
                      if (event.type === 'dismissed') { setShowPicker(false); return; }
                      if (d) {
                        if (pickerMode === 'date') {
                          setDateObject(d);
                          setPickerMode('time');
                        } else {
                          const combined = new Date(dateObject);
                          combined.setHours(d.getHours(), d.getMinutes());
                          setDateObject(combined);
                          setShowPicker(false);
                          setPickerMode('date');
                        }
                      }
                    }}
                  />
                )}
              </>
            )}
            <Text style={styles.fieldLabel}>Lieu / Salle *</Text>
            <TextInput style={styles.input} placeholder="Ex: Gymnase Carpentier" placeholderTextColor="#A1A1A6" value={salle} onChangeText={setSalle} />
            <Text style={styles.fieldLabel}>Contact</Text>
            <TextInput style={styles.input} placeholder="Ex: 06 12 34 56 78" placeholderTextColor="#A1A1A6" value={contact} onChangeText={setContact} keyboardType="phone-pad" />
            <Text style={styles.fieldLabel}>Prix d'entrée sur place (€)</Text>
            <TextInput style={styles.input} placeholder="Ex: 15" placeholderTextColor="#A1A1A6" value={prix} onChangeText={setPrix} keyboardType="numeric" />
            <Text style={styles.fieldLabel}>Affiche</Text>
            <TouchableOpacity style={styles.imagePicker} onPress={pickImage}>
              <Text style={{ color: '#555' }}>{affiche ? "✅ Image sélectionnée — changer" : "📷 Choisir une image"}</Text>
            </TouchableOpacity>
            {affiche && <Image source={{ uri: affiche.uri }} style={styles.preview} />}
            <View style={{ height: 40 }} />
          </ScrollView>
        </KeyboardAvoidingView>
      </Animated.View>
    </Modal>
  );
}
// ─────────────────────────────────────────────
// SCREEN PRINCIPAL
// ─────────────────────────────────────────────
export default function EvenementsScreen({ navigation, route }) {
  const [search, setSearch] = useState('');
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedEvent, setSelectedEvent] = useState(null);
  const [sheetVisible, setSheetVisible] = useState(false);
  const [addSheetVisible, setAddSheetVisible] = useState(false);

  useEffect(() => {
  if (route?.params?.openAddSheet) {
    setAddSheetVisible(true);
    navigation.setParams({ openAddSheet: false });
  }
}, [route?.params?.openAddSheet]);

useEffect(() => {
  fetchEvenements();
}, []);

  const fetchEvenements = async () => {
    try {
      const auth = getAuth();
      const idToken = await auth.currentUser.getIdToken();
      const response = await fetch(
        'https://europe-west9-hitting-23de9.cloudfunctions.net/getEvenements',
        { headers: { 'Authorization': `Bearer ${idToken}` } }
      );
      const data = await response.json();
     if (data.success) {
        const months = ['JAN','FEV','MAR','AVR','MAI','JUN','JUL','AOU','SEP','OCT','NOV','DEC'];
        const now = new Date();
        const mapped = data.evenements.map(e => {
          let jour = '--', mois = '---';
          const d = e.dateRaw ? new Date(e.dateRaw) : (e.dateFormatee ? new Date(e.dateFormatee) : null);
          if (d && !isNaN(d)) {
            jour = String(d.getDate()).padStart(2, '0');
            mois = months[d.getMonth()];
          }
          const isPast = d && !isNaN(d) ? d < now : false;
          return { ...e, jour, mois, dateText: e.dateFormatee, salle: e.adresse, isPast };
        });
      const upcoming = mapped
  .filter(e => !e.isPast)
  .sort((a, b) => new Date(a.dateRaw || a.dateFormatee) - new Date(b.dateRaw || b.dateFormatee));

const past = mapped
  .filter(e => e.isPast)
  .sort((a, b) => new Date(b.dateRaw || b.dateFormatee) - new Date(a.dateRaw || a.dateFormatee));

setEvents([...upcoming, ...past]);
      }
    } catch (error) {
      console.error('❌ Erreur fetchEvenements:', error);
    } finally {
      setLoading(false);
    }
  };

  const filteredEvents = events.filter((e) =>
    (e.titre || '').toLowerCase().includes(search.toLowerCase()) ||
    (e.club || '').toLowerCase().includes(search.toLowerCase()) ||
    (e.adresse || '').toLowerCase().includes(search.toLowerCase())
  );

  return (
    <View style={styles.container}>
      <StatusBar barStyle="light-content" translucent backgroundColor="transparent" />
      <TouchableOpacity onPress={() => navigation.goBack()} style={styles.floatingBackBtn}>
        <Text style={styles.backArrow}>←</Text>
      </TouchableOpacity>

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollContent} stickyHeaderIndices={[1]}>
        <View style={styles.imageHeaderContainer}>
          <Image source={{ uri: 'https://images.unsplash.com/photo-1549719386-74dfcbf7dbed?w=800' }} style={styles.headerImage} />
          <View style={styles.overlay} />
        </View>

        <View style={styles.searchBarWrapper}>
          <View style={styles.searchBar}>
            <TextInput style={styles.searchInput} placeholder="Rechercher un événement" placeholderTextColor="#8E8E93" value={search} onChangeText={setSearch} />
            <Text style={styles.searchIcon}>🔍</Text>
          </View>
        </View>

        <View style={styles.listContainer}>
          {loading ? (
            <View style={styles.emptyContainer}>
              <ActivityIndicator size="large" color="#E53935" />
            </View>
          ) : filteredEvents.length === 0 ? (
            <View style={styles.emptyContainer}>
              <Text style={styles.emptyText}>Aucun événement trouvé</Text>
            </View>
          ) : (
            filteredEvents.map((event) => (
              <EventCard key={event.id} event={event} onPress={() => { setSelectedEvent(event); setSheetVisible(true); }} />
            ))
          )}
        </View>
         </ScrollView>

      <EventDetailsBottomSheet
        visible={sheetVisible}
        event={selectedEvent}
        onClose={() => { setSheetVisible(false); setSelectedEvent(null); }}
      />

      <AddEventSheet
        visible={addSheetVisible}
        onClose={() => setAddSheetVisible(false)}
        onAdd={(newEvent) => setEvents(prev => [newEvent, ...prev])}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#FAF9F6' },
  scrollContent: { paddingBottom: TAB_BAR_HEIGHT + 20 },
  imageHeaderContainer: { height: 220, position: 'relative' },
  headerImage: { width: '100%', height: 220, resizeMode: 'cover' },
  overlay: { ...StyleSheet.absoluteFillObject, height: 220, backgroundColor: 'rgba(0,0,0,0.3)' },
  floatingBackBtn: { position: 'absolute', top: SAFE_AREA_TOP + 8, left: 18, width: 38, height: 38, borderRadius: 19, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', alignItems: 'center', zIndex: 999 },
  backArrow: { color: '#fff', fontSize: 20, fontWeight: 'bold' },
  searchBarWrapper: { width: '100%', backgroundColor: '#FAF9F6', paddingHorizontal: 20, paddingTop: SAFE_AREA_TOP + 8, paddingBottom: 16, marginTop: -(SAFE_AREA_TOP + 24), zIndex: 100 },
  searchBar: { flexDirection: 'row', alignItems: 'center', height: 48, backgroundColor: '#FFFFFF', borderRadius: 24, paddingHorizontal: 18, shadowColor: '#000', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.12, shadowRadius: 8, elevation: 5, borderWidth: 1.5, borderColor: '#42A5F5' },
  searchInput: { flex: 1, fontSize: 15, color: '#1C1C1E', height: '100%' },
  searchIcon: { fontSize: 16, color: '#8E8E93' },
  listContainer: { paddingHorizontal: 18, gap: 16 },
  emptyContainer: { paddingVertical: 40, alignItems: 'center' },
  emptyText: { fontSize: 15, color: '#8E8E93', fontWeight: '500' },
  card: { backgroundColor: '#FFFFFF', borderRadius: 16, shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.06, shadowRadius: 8, elevation: 3, borderWidth: 0.5, borderColor: '#E5E5EA', overflow: 'hidden' },
  cardHeader: { height: 64, backgroundColor: '#5C6BC0', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16 },
  dateBadge: { width: 44, height: 44, backgroundColor: '#FFCA28', borderRadius: 8, justifyContent: 'center', alignItems: 'center' },
  dateDay: { fontSize: 15, fontWeight: '900', color: '#1A237E', lineHeight: 16 },
  dateMonth: { fontSize: 9, fontWeight: '800', color: '#1A237E', marginTop: 1 },
  calendarIcon: { fontSize: 24 },
  statusBadge: { backgroundColor: '#FFCA28', borderRadius: 12, paddingHorizontal: 10, paddingVertical: 4 },
  statusText: { fontSize: 10, fontWeight: '800', color: '#1A237E' },
  cardBody: { padding: 16 },
  cardTitle: { fontSize: 18, fontWeight: '800', color: '#1C1C1E', marginBottom: 6 },
  cardSub: { fontSize: 13, color: '#8E8E93', fontWeight: '500', marginTop: 2 },
  divider: { height: 0.5, backgroundColor: '#E5E5EA', marginHorizontal: 16 },
  cardFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12 },
  clubName: { fontSize: 13, color: '#8E8E93', fontWeight: '600' },
  priceBadge: { backgroundColor: '#FFCA28', borderRadius: 14, paddingHorizontal: 12, paddingVertical: 5 },
  priceText: { fontSize: 11, fontWeight: '800', color: '#1A237E' },
   formContainer: { flex: 1, backgroundColor: '#FAF9F6' },
  formSheet: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: '#FAF9F6',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.15,
    shadowRadius: 20,
    elevation: 20,
    overflow: 'hidden',
    zIndex: 1000,
  },
  formHeader: { height: 56, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 18, borderBottomWidth: 0.5, borderBottomColor: '#E5E5EA', backgroundColor: '#FFFFFF' },
  formHeaderTitle: { fontSize: 17, fontWeight: '800', color: '#1C1C1E' },
  formCancelTxt: { fontSize: 16, color: '#FF3B30', fontWeight: '500' },
  formCreateTxt: { fontSize: 16, color: '#007AFF', fontWeight: '700' },
  formScroll: { padding: 18 },
  fieldLabel: { fontSize: 14, fontWeight: '700', color: '#3A3A3C', marginBottom: 8, marginTop: 8 },
  input: { height: 48, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E5E5EA', borderRadius: 10, paddingHorizontal: 14, fontSize: 15, color: '#1C1C1E', marginBottom: 8, justifyContent: 'center' },
  imagePicker: { padding: 15, backgroundColor: '#EEE', borderRadius: 10, alignItems: 'center', marginBottom: 8 },
  // Affiche montrée entière (souvent en portrait), comme elle sera publiée
  preview: { width: '100%', height: 240, borderRadius: 10, marginTop: 8, resizeMode: 'contain', backgroundColor: '#F2F2F7' },
  cardPast: { opacity: 0.55 },
  cardHeaderPast: { backgroundColor: '#9E9E9E' },
  dateBadgePast: { backgroundColor: '#E0E0E0' },
  dateTxtPast: { color: '#616161' },
  statusBadgePast: { backgroundColor: '#E0E0E0' },
  statusTextPast: { color: '#616161' },
});

const croix = StyleSheet.create({
  zone: { position: 'absolute', top: 4, right: 8, minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center', zIndex: 2 },
  txt: { fontSize: 24, color: '#666' },
});

const bs = StyleSheet.create({
  overlay: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.5)' },
  sheet: { position: 'absolute', bottom: 0, left: 0, right: 0, backgroundColor: '#F7F7F7', borderTopLeftRadius: 24, borderTopRightRadius: 24, shadowColor: '#000', shadowOffset: { width: 0, height: -4 }, shadowOpacity: 0.15, shadowRadius: 12, elevation: 24 },
  // Zone de glissement : 44 pt de haut au minimum
  handleRow: { alignItems: 'center', justifyContent: 'center', minHeight: 44, paddingTop: 12, paddingBottom: 8 },
  handle: { width: 44, height: 5, borderRadius: 3, backgroundColor: '#C7C7CC' },
  scrollContent: { paddingHorizontal: 20, paddingBottom: 20 },
  posterContainer: { width: '100%', aspectRatio: 3 / 4, borderRadius: 16, overflow: 'hidden', backgroundColor: '#E0E0E0', marginBottom: 16 },
  posterImage: { width: '100%', height: '100%' },
  detailsContainer: { paddingBottom: 10 },
  headerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  statusBadge: { backgroundColor: '#FFCA28', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 4 },
  statusText: { fontSize: 11, fontWeight: '800', color: '#1A237E' },
  priceBadge: { backgroundColor: '#FFF3E0', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 4 },
  priceText: { fontSize: 13, fontWeight: '800', color: '#EF6C00' },
  title: { fontSize: 22, fontWeight: '900', color: '#1C1C1E', marginBottom: 16, letterSpacing: -0.3 },
  infoRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 10 },
  infoIcon: { fontSize: 16, marginRight: 10, width: 20, textAlign: 'center' },
  infoTxt: { fontSize: 14, color: '#3A3A3C', fontWeight: '500' },
  sectionTitle: { fontSize: 16, fontWeight: '800', color: '#1C1C1E', marginTop: 20, marginBottom: 8 },
  description: { fontSize: 14, color: '#8E8E93', lineHeight: 20, marginBottom: 20 },
});
import React, { useState, useRef, useCallback } from "react";
import { LinearGradient } from "expo-linear-gradient";
import { useNotifications } from "../NotificationContext";
import { TAB_BAR_HEIGHT } from "./components/BottomTabBar";
import { getAuth } from "firebase/auth";
import { getFirestore } from "firebase/firestore";
import { doc, getDoc } from "firebase/firestore";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as ImagePicker from "expo-image-picker";
import { Keyboard } from "react-native";
import DateTimePicker from "@react-native-community/datetimepicker";
import { useFocusEffect } from "@react-navigation/native";
import { EditBoxeurSheet } from "./FicheBoxeur";
import useHauteurFeuille from "./components/useHauteurFeuille";
import { nomsDuBoxeur } from "./utils/boxeur";
import { texteKg } from "./utils/poids";
import {
  View,
  Text,
  ScrollView,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Dimensions,
  Platform,
  StatusBar,
  Image,
  Modal,
  Animated,
  KeyboardAvoidingView,
  Pressable,
  Alert,
  ActivityIndicator,
  InputAccessoryView,
} from "react-native";

const { width, height } = Dimensions.get("window");

// Rejette si `promise` ne se règle pas dans `ms` millisecondes.
// Sert de filet de sécurité sur les appels réseau/Firestore qui peuvent
// rester bloqués sans jamais résoudre ni rejeter (fetch RN sans timeout).
const withTimeout = (promise, ms, label = "opération") =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error(`Timeout (${ms} ms) : ${label}`)),
        ms,
      ),
    ),
  ]);

const NIVEAUX = ["Débutant", "Espoir", "Elite"];
const SEXES = ["Homme", "Femme"];
// Les quatre champs du palmarès tiennent sur une seule ligne.
const PALMARES_KEYS = ["victoires", "defaites", "nuls", "ko"];

// Libellés des champs obligatoires, dans l'ordre du formulaire.
// Seule liste utilisée par l'alerte et par le bandeau d'erreur.
const REQUIRED_LABELS = {
  prenom: "le prénom",
  nom: "le nom",
  dateNaissance: "la date de naissance",
  sexe: "le sexe",
  numeroLicence: "le numéro de licence",
  photoLicence: "la photo de la licence",
  niveau: "le niveau",
  poids: "le poids",
  palmares: "le palmarès (victoires, défaites, nuls, K.O)",
};

// Libellés des champs en erreur, dans l'ordre du formulaire.
const champsManquants = (errors) =>
  Object.keys(REQUIRED_LABELS)
    .filter((k) =>
      k === "palmares" ? PALMARES_KEYS.some((p) => errors[p]) : errors[k],
    )
    .map((k) => REQUIRED_LABELS[k]);

function BoxerCard({ boxer, onEdit, onPress, onResume }) {
  const borderColor = boxer.sexe === "F" ? "#E91E63" : "#2196F3";

  const handlePress = () => {
    if (boxer.refuse) {
      onResume && onResume(boxer); // fiche refusée → reprise de la saisie
    } else if (!boxer.enAttente) {
      onPress && onPress(boxer);
    }
  };

  return (
    <TouchableOpacity
      activeOpacity={0.7}
      onPress={handlePress}
      style={[
        s.card,
        {
          borderLeftColor: boxer.refuse
            ? "#E53935"
            : boxer.enAttente
              ? "#8A5A00" // attente (design system)
              : borderColor,
        },
        // En attente : plus d'opacité sur la carte (texte illisible) ; l'état
        // est porté par la pastille « En attente » et le bord gauche.
      ]}
    >
      <Image source={{ uri: boxer.avatar }} style={s.avatar} />
      <View style={s.cardInfo}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={s.cardName}>{boxer.nom}</Text>
          {boxer.enAttente && (
            <View style={s.attenteBadge}>
              <Text style={s.attenteBadgeTxt}>En attente</Text>
            </View>
          )}
          {boxer.refuse && (
            <View style={s.refuseBadge}>
              <Text style={s.refuseBadgeTxt}>Refusé</Text>
            </View>
          )}
        </View>
        {boxer.refuse && (
          <>
            <Text style={s.refuseMotif} numberOfLines={2}>
              Motif : {boxer.motifRefus || "aucun motif précisé"}
            </Text>
            <Text style={s.refuseAction}>Toucher pour corriger et renvoyer ›</Text>
          </>
        )}
        <Text style={s.cardMeta}>
          {boxer.categorie} · {boxer.poids} · {boxer.kg}
        </Text>
        <View style={s.statsRow}>
          {[
            // Total = hors Hitting + combats Hitting, comme sur la fiche
            { label: "VIC.", value: (boxer.vic || 0) + (boxer.vicHitting || 0) },
            { label: "DEF.", value: (boxer.def || 0) + (boxer.defHitting || 0) },
            { label: "NULS", value: (boxer.nuls || 0) + (boxer.nulsHitting || 0) },
            { label: "K.O", value: (boxer.ko || 0) + (boxer.koHitting || 0) },
          ].map(({ label, value }) => (
            <View key={label} style={s.statItem}>
              <Text style={s.statVal}>{value}</Text>
              <Text style={s.statLbl}>{label}</Text>
            </View>
          ))}
        </View>
      </View>
      {!boxer.enAttente && !boxer.refuse && ( // ✅ bouton édition masqué si en attente ou refusé
        <TouchableOpacity
          style={[s.editBtn, { backgroundColor: borderColor + "18" }]}
          onPress={(e) => {
            e.stopPropagation();
            onEdit && onEdit(boxer);
          }}
        >
          <Text style={[s.editIcon, { color: borderColor }]}>✏️</Text>
        </TouchableOpacity>
      )}
    </TouchableOpacity>
  );
}

const INPUT_ACCESSORY_ID = "numericDoneBoxeur";

// Airtable renvoie la date au format AAAA-MM-JJ ; le formulaire travaille en JJ/MM/AAAA.
const isoVersDateFormulaire = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  if (!m) return { texte: "", date: null };
  const [, aaaa, mm, jj] = m;
  return {
    texte: `${jj}/${mm}/${aaaa}`,
    date: new Date(Number(aaaa), Number(mm) - 1, Number(jj)),
  };
};

// Sans `boxeurARenvoyer` : création d'un boxeur (addBoxeurEnAttente).
// Avec `boxeurARenvoyer` (fiche refusée) : formulaire prérempli, puis renvoi
// de la même fiche en validation (resoumettreBoxeur) et appel de `onResent`.
function AddBoxeurSheet({ visible, onClose, onAdd, boxeurARenvoyer, onResent }) {
  // 90 % de l'écran, sans jamais passer sous la barre d'état ni l'encoche
  const hauteurFeuille = useHauteurFeuille(0.9);
  const modeRenvoi = !!boxeurARenvoyer;
  const slideAnim = useRef(new Animated.Value(height)).current;
  const backdropAnim = useRef(new Animated.Value(0)).current;
  const prenomRef = useRef(null);
  const nomRef = useRef(null);
  const numeroLicenceRef = useRef(null);
  const poidsRef = useRef(null);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [dateObj, setDateObj] = useState(null);
  // iOS : date affichée par la roulette, écrite dans le champ seulement sur « Valider ».
  const [dateTemp, setDateTemp] = useState(new Date(2000, 0, 1));

  React.useEffect(() => {
    const showEvent =
      Platform.OS === "android" ? "keyboardDidShow" : "keyboardWillShow";
    const hideEvent =
      Platform.OS === "android" ? "keyboardDidHide" : "keyboardWillHide";

    const showSub = Keyboard.addListener(showEvent, (e) => {
      setKeyboardHeight(e.endCoordinates.height);
    });
    const hideSub = Keyboard.addListener(hideEvent, () => {
      setKeyboardHeight(0);
    });

    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  const [photoLicence, setPhotoLicence] = useState(null);
  const [photoBoxeur, setPhotoBoxeur] = useState(null);
  const [nom, setNom] = useState("");
  const [prenom, setPrenom] = useState("");
  const [dateNaissance, setDateNaissance] = useState("");
  const [sexe, setSexe] = useState(null);
  const [niveau, setNiveau] = useState(null);
  const [poids, setPoids] = useState("");
  const [categoriePoids, setCategoriePoids] = useState(null);
  const [numeroLicence, setNumeroLicence] = useState("");
  const [errors, setErrors] = useState({});
  const [loading, setLoading] = useState(false);
  const [victoires, setVictoires] = useState("");
  const [defaites, setDefaites] = useState("");
  const [nuls, setNuls] = useState("");
  const [ko, setKo] = useState("");

  // Reprise d'une fiche refusée : on remet ce que le coach avait saisi.
  // Les photos déjà envoyées sont gardées telles quelles (pas de base64) :
  // elles ne sont renvoyées au serveur que si le coach en choisit une nouvelle.
  React.useEffect(() => {
    if (!visible || !boxeurARenvoyer) return;
    const b = boxeurARenvoyer;
    const date = isoVersDateFormulaire(b.dateNaissance);
    setNom(b.nom || "");
    setPrenom(b.prenom || "");
    setDateNaissance(date.texte);
    setDateObj(date.date);
    setSexe(SEXES.includes(b.sexe) ? b.sexe : null);
    setNiveau(NIVEAUX.includes(b.niveau) ? b.niveau : null);
    setPoids(b.poids ? String(b.poids) : "");
    setCategoriePoids(b.categoriePoids || null);
    setNumeroLicence(b.numeroLicence ? String(b.numeroLicence) : "");
    // 0 revient sous la forme « 0 » : seule une valeur absente laisse le champ vide.
    setVictoires(b.vic != null ? String(b.vic) : "");
    setDefaites(b.def != null ? String(b.def) : "");
    setNuls(b.nuls != null ? String(b.nuls) : "");
    setKo(b.ko != null ? String(b.ko) : "");
    setPhotoBoxeur(b.photo ? { uri: b.photo, base64: null } : null);
    setPhotoLicence(b.photoLicence ? { uri: b.photoLicence, base64: null } : null);
    setErrors({});
  }, [visible, boxeurARenvoyer]);

  const handlePickPhotoBoxeur = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      Alert.alert("Permission requise", "Autorisez l'accès à vos photos.");
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.8,
      base64: true,
    });
    if (!result.canceled) {
      setPhotoBoxeur(result.assets[0]);
      setErrors((p) => ({ ...p, photoBoxeur: false }));
    }
  };

  const handleTakePhotoBoxeur = async () => {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      Alert.alert(
        "Permission requise",
        "Autorisez l'accès à l'appareil photo.",
      );
      return;
    }
    const result = await ImagePicker.launchCameraAsync({
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.8,
      base64: true,
    });
    if (!result.canceled) {
      setPhotoBoxeur(result.assets[0]);
      setErrors((p) => ({ ...p, photoBoxeur: false }));
    }
  };

  const handleChangePhotoBoxeur = () => {
    Alert.alert("Photo du boxeur", "Sélectionnez une option :", [
      { text: "Prendre une photo 📷", onPress: handleTakePhotoBoxeur },
      {
        text: "Choisir depuis la bibliothèque 🖼️",
        onPress: handlePickPhotoBoxeur,
      },
      { text: "Annuler", style: "cancel" },
    ]);
  };

  const handlePickPhotoLicence = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      Alert.alert("Permission requise", "Autorisez l'accès à vos photos.");
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsEditing: true,
      quality: 0.7,
      base64: true,
    });
    if (!result.canceled) {
      setPhotoLicence(result.assets[0]);
      setErrors((p) => ({ ...p, photoLicence: false }));
    }
  };

  const handleTakePhotoLicence = async () => {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      Alert.alert(
        "Permission requise",
        "Autorisez l'accès à l'appareil photo.",
      );
      return;
    }
    const result = await ImagePicker.launchCameraAsync({
      allowsEditing: true,
      quality: 0.7,
      base64: true,
    });
    if (!result.canceled) {
      setPhotoLicence(result.assets[0]);
      setErrors((p) => ({ ...p, photoLicence: false }));
    }
  };

  const handleChangePhotoLicence = () => {
    Alert.alert("Photo de la licence", "Sélectionnez une option :", [
      { text: "Prendre une photo 📷", onPress: handleTakePhotoLicence },
      {
        text: "Choisir depuis la bibliothèque 🖼️",
        onPress: handlePickPhotoLicence,
      },
      { text: "Annuler", style: "cancel" },
    ]);
  };

  const formaterDate = (d) => {
    const jj = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    return `${jj}/${mm}/${d.getFullYear()}`;
  };

  const ouvrirDatePicker = () => {
    if (Platform.OS === "ios") {
      Keyboard.dismiss();
      setDateTemp(dateObj || new Date(2000, 0, 1));
    }
    setShowDatePicker(true);
  };

  const validerDateIos = () => {
    setDateObj(dateTemp);
    setDateNaissance(formaterDate(dateTemp));
    setErrors((p) => ({ ...p, dateNaissance: false }));
    setShowDatePicker(false);
  };

  React.useEffect(() => {
    if (visible) {
      Animated.parallel([
        Animated.spring(slideAnim, {
          toValue: 0,
          useNativeDriver: true,
          tension: 65,
          friction: 11,
        }),
        Animated.timing(backdropAnim, {
          toValue: 1,
          duration: 250,
          useNativeDriver: true,
        }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(slideAnim, {
          toValue: height,
          duration: 300,
          useNativeDriver: true,
        }),
        Animated.timing(backdropAnim, {
          toValue: 0,
          duration: 250,
          useNativeDriver: true,
        }),
      ]).start();
    }
  }, [visible]);

  const resetForm = () => {
    setNom("");
    setPrenom("");
    setDateNaissance("");
    setSexe(null);
    setNiveau(null);
    setPoids("");
    setCategoriePoids(null);
    setNumeroLicence("");
    setErrors({});
    setPhotoLicence(null);
    setPhotoBoxeur(null);
    setVictoires("");
    setDefaites("");
    setNuls("");
    setKo("");
  };

  // Fermeture sans question : après un envoi réussi, ou quand rien n'est saisi.
  const fermerEtEffacer = () => {
    resetForm();
    onClose();
  };

  const saisieEnCours = () =>
    [nom, prenom, dateNaissance, poids, numeroLicence, victoires, defaites, nuls, ko]
      .some((v) => String(v || "").trim() !== "") ||
    !!(sexe || niveau || categoriePoids || photoLicence || photoBoxeur);

  // Croix, fond touchable et retour Android : confirmation si un champ est rempli.
  const handleClose = () => {
    if (!saisieEnCours()) {
      fermerEtEffacer();
      return;
    }
    Alert.alert("Abandonner la saisie ?", undefined, [
      { text: "Continuer", style: "cancel" },
      { text: "Abandonner", style: "destructive", onPress: fermerEtEffacer },
    ]);
  };

  const validate = () => {
    const e = {};
    if (!nom.trim()) e.nom = true;
    if (!prenom.trim()) e.prenom = true;
    if (!dateNaissance) e.dateNaissance = true;
    if (!sexe) e.sexe = true;
    if (!niveau) e.niveau = true;
    if (!numeroLicence.trim()) e.numeroLicence = true;
    if (!photoLicence) e.photoLicence = true;
    // 0 est une valeur valide : seul un champ vide bloque l'envoi.
    if (!poids.trim()) e.poids = true;
    if (!victoires.trim()) e.victoires = true;
    if (!defaites.trim()) e.defaites = true;
    if (!nuls.trim()) e.nuls = true;
    if (!ko.trim()) e.ko = true;
    return e;
  };

  const handleSubmit = async () => {
    const e = validate();
    if (Object.keys(e).length > 0) {
      setErrors(e);
      const missing = champsManquants(e).map((l) => `• ${l}`);
      Alert.alert(
        "Champs obligatoires manquants",
        `Merci de compléter :\n${missing.join("\n")}`,
      );
      return;
    }

    setLoading(true);
    const t0 = Date.now();
    const endpoint = modeRenvoi ? "resoumettreBoxeur" : "addBoxeurEnAttente";
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      console.warn(
        `⏱️ [handleSubmit] Timeout 15 s atteint → abort de ${endpoint}`,
      );
      controller.abort();
    }, 15000);

    try {
      console.log("① [handleSubmit] validation OK, envoi en cours…");
      const auth = getAuth();
      if (!auth.currentUser) {
        throw new Error("Utilisateur non authentifié (auth.currentUser est null)");
      }

      console.log("② [handleSubmit] récupération de l'idToken…");
      const idToken = await withTimeout(
        auth.currentUser.getIdToken(),
        10000,
        "getIdToken",
      );

      console.log("③ [handleSubmit] lecture Firestore coaches/{uid}…");
      const db = getFirestore();
      const coachDoc = await withTimeout(
        getDoc(doc(db, "coaches", auth.currentUser.uid)),
        10000,
        "getDoc(coaches)",
      );
      if (!coachDoc.exists()) {
        throw new Error("Document coach introuvable (coaches/" + auth.currentUser.uid + ")");
      }
      const coachData = coachDoc.data();
      const clubId = coachData.clubId;
      const clubName = coachData.clubName;
      const coachEmail = coachData.email;
      console.log(`④ [handleSubmit] coach OK, appel de ${endpoint}…`);
      // Prénom mis en forme et nom en majuscules, comme à l'affichage
      const nomsEnvoyes = nomsDuBoxeur(prenom, nom);

      const response = await fetch(
        `https://europe-west9-hitting-23de9.cloudfunctions.net/${endpoint}`,
        {
          method: "POST",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            ...(modeRenvoi ? { boxeurId: boxeurARenvoyer.id } : {}),
            nom: nomsEnvoyes.nomFamille,
            prenom: nomsEnvoyes.prenom,
            dateNaissance,
            sexe,
            categorie: sexe === "Homme" ? "Seniors H" : "Seniors F",
            categoriePoids: categoriePoids || "",
            poids,
            niveau,
            numeroLicence,
            coachEmail,
            clubName,
            clubId,
            victoires: victoires ? parseInt(victoires) : 0,
            defaites: defaites ? parseInt(defaites) : 0,
            nuls: nuls ? parseInt(nuls) : 0,
            ko: ko ? parseInt(ko) : 0,
            photoLicenceBase64: photoLicence ? photoLicence.base64 : null,
            photoBoxeurBase64: photoBoxeur ? photoBoxeur.base64 : null,
          }),
        },
      );

      console.log("⑤ [handleSubmit] réponse HTTP:", response.status);
      if (!response.ok) {
        const err = new Error(`${endpoint} a répondu ${response.status}`);
        err.status = response.status;
        throw err;
      }
      console.log(`✅ [handleSubmit] terminé en ${Date.now() - t0} ms`);

      if (modeRenvoi) {
        Alert.alert(
          "✅ Demande renvoyée",
          "Vos corrections ont été envoyées. Un administrateur va examiner à nouveau la demande.",
        );
        onResent && onResent();
        fermerEtEffacer();
        return;
      }

      Alert.alert(
        "✅ Demande envoyée",
        "Le boxeur a été envoyé en validation. Un administrateur va examiner la demande.",
      );

      onAdd({
        id: Date.now().toString(),
        // prenom, nomFamille et nom complet affiché : jamais redécoupés
        ...nomsDuBoxeur(prenom, nom),
        sexe: sexe === "Homme" ? "H" : "F",
        categorie: sexe === "Homme" ? "Seniors H" : "Seniors F",
        poids: categoriePoids || "Non défini",
        kg: poids ? `${poids} kg` : "—",
        vic: victoires ? parseInt(victoires) : 0,
        def: defaites ? parseInt(defaites) : 0,
        nuls: nuls ? parseInt(nuls) : 0,
        ko: ko ? parseInt(ko) : 0,
        enAttente: true,
        avatar: photoBoxeur
          ? photoBoxeur.uri
          : sexe === "Femme"
            ? "https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=150&h=150&fit=crop&crop=face"
            : "https://images.unsplash.com/photo-1506794778202-cad84cf45f1d?w=150&h=150&fit=crop&crop=face",
      });

      fermerEtEffacer();
    } catch (error) {
      const aborted = error?.name === "AbortError";
      console.error(
        `❌ [handleSubmit] échec après ${Date.now() - t0} ms:`,
        aborted ? "requête interrompue (timeout 15 s)" : error?.message || error,
      );
      let message = aborted
        ? "Délai dépassé. Vérifiez votre connexion et réessayez."
        : "Impossible d'ajouter le boxeur. Veuillez réessayer.";
      if (!aborted && modeRenvoi) {
        message =
          error?.status === 409
            ? "Cette demande n'est plus refusée : elle a peut-être déjà été renvoyée. Rafraîchissez la liste."
            : "Impossible de renvoyer la demande. Veuillez réessayer.";
      }
      Alert.alert("Erreur", message);
    } finally {
      clearTimeout(timeoutId);
      setLoading(false);
    }
  };

  if (!visible) return null;

  return (
    <Modal
      transparent
      visible={visible}
      animationType="none"
      onRequestClose={handleClose}
    >
      <Animated.View style={[s.backdrop, { opacity: backdropAnim }]}>
        <Pressable style={{ flex: 1 }} onPress={handleClose} />
      </Animated.View>

      <Animated.View
        style={[s.sheet, { height: hauteurFeuille, transform: [{ translateY: slideAnim }] }]}
      >
        <View style={s.handleBar} />
        <View style={s.sheetHeader}>
          <TouchableOpacity
            onPress={handleClose}
            style={s.closeBtn}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel="Fermer"
          >
            <Text style={s.closeBtnTxt}>✕</Text>
          </TouchableOpacity>
          <Text style={s.sheetTitle}>
            {modeRenvoi ? "Corriger la demande" : "Ajouter un boxeur"}
          </Text>
          <View style={{ width: 36 }} />
        </View>

        {/* ✅ KeyboardAvoidingView DANS la sheet, pas autour du Modal */}
        <KeyboardAvoidingView
          style={{ flex: 1 }}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          <ScrollView
            showsVerticalScrollIndicator={false}
            contentContainerStyle={[
              s.sheetBody,
              {
                paddingBottom:
                  Platform.OS === "android" ? keyboardHeight + 20 : 20,
              },
            ]}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
          >
            {modeRenvoi && (
              <View style={s.refuseBanner}>
                <Text style={s.refuseBannerTitle}>Demande refusée</Text>
                <Text style={s.refuseBannerTxt}>
                  {boxeurARenvoyer.motifRefus || "Aucun motif précisé."}
                </Text>
                <Text style={s.refuseBannerHint}>
                  Corrigez ce qui est indiqué puis renvoyez la demande.
                </Text>
              </View>
            )}
            <View style={s.boxeurPhotoSection}>
              <View style={s.boxeurPhotoContainer}>
                {photoBoxeur ? (
                  <Image
                    source={{ uri: photoBoxeur.uri }}
                    style={s.boxeurPhoto}
                  />
                ) : (
                  <View style={[s.boxeurPhoto, s.boxeurPhotoEmpty]} />
                )}
                <TouchableOpacity
                  activeOpacity={0.8}
                  onPress={handleChangePhotoBoxeur}
                  style={s.boxeurPhotoEditBadge}
                >
                  <Text style={s.avatarEditIcon}>✏️</Text>
                </TouchableOpacity>
              </View>
              <Text style={s.boxeurPhotoLabel}>Photo</Text>
            </View>

            <Text style={s.sectionLabel}>IDENTITÉ</Text>
            <View style={s.row}>
              <View style={{ flex: 1 }}>
                <Text style={s.fieldLabel}>Prénom *</Text>
      <TextInput
  style={[s.input, errors.prenom && s.inputError]}
  placeholder="Jean"
  placeholderTextColor="#C0C0C0"
  value={prenom}
  onChangeText={(v) => { setPrenom(v); setErrors((p) => ({ ...p, prenom: false })); }}
  autoCapitalize="words"
  ref={prenomRef}
  returnKeyType="next"
  onSubmitEditing={() => nomRef.current?.focus()}
/>
              </View>
              <View style={{ width: 12 }} />
              <View style={{ flex: 1 }}>
                <Text style={s.fieldLabel}>Nom *</Text>
                <TextInput
                  style={[s.input, errors.nom && s.inputError]}
                  placeholder="DUPONT"
                  placeholderTextColor="#C0C0C0"
                  value={nom}
               onChangeText={(v) => { setNom(v); setErrors((p) => ({ ...p, nom: false })); }}
 autoCapitalize="characters"
 ref={nomRef}
 returnKeyType="next"
 onSubmitEditing={() => numeroLicenceRef.current?.focus()}
/>
              </View>
            </View>

            <Text style={s.fieldLabel}>Date de naissance *</Text>
            <Pressable onPress={ouvrirDatePicker}>
              <View pointerEvents="none">
                <TextInput
                  style={[s.input, { marginBottom: 16 }, errors.dateNaissance && s.inputError]}
                  placeholder="jj/mm/aaaa"
                  placeholderTextColor="#C0C0C0"
                  value={dateNaissance}
                  editable={false}
                />
              </View>
            </Pressable>

     {Platform.OS === "android" && showDatePicker && (
  <>
    <View style={s.datePickerHeader}>
      <TouchableOpacity onPress={() => setShowDatePicker(false)}>
        <Text style={s.datePickerDoneTxt}>Valider</Text>
      </TouchableOpacity>
    </View>
    <DateTimePicker
      value={dateObj || new Date(2000, 0, 1)}
      mode="date"
      display={Platform.OS === 'ios' ? 'spinner' : 'spinner'}
      themeVariant="light"
      locale="fr-FR"
      style={{ height: 180 }}
      maximumDate={new Date()}
      onChange={(event, selectedDate) => {
        setShowDatePicker(false); // ✅ toujours fermer, quoi qu'il arrive
        if (event.type === 'dismissed') return;
        if (selectedDate) {
          setDateObj(selectedDate);
          const jj = String(selectedDate.getDate()).padStart(2, '0');
          const mm = String(selectedDate.getMonth() + 1).padStart(2, '0');
          const aaaa = selectedDate.getFullYear();
          setDateNaissance(`${jj}/${mm}/${aaaa}`);
          setErrors((p) => ({ ...p, dateNaissance: false }));
        }
      }}
    />
  </>
)}

            <Text style={s.fieldLabel}>Sexe *</Text>
            <View style={[s.row, { marginBottom: 20 }]}>
              {SEXES.map((s_) => (
                <TouchableOpacity
                  key={s_}
                  style={[
                    s.toggleBtn,
                    { flex: 1, marginHorizontal: 4 },
                    sexe === s_ && s.toggleBtnActive,
                    errors.sexe && s.toggleBtnError,
                  ]}
                  onPress={() => {
                    setSexe(s_);
                    setErrors((p) => ({ ...p, sexe: false }));
                  }}
                >
                  <Text style={[s.toggleTxt, sexe === s_ && s.toggleTxtActive]}>
                    {s_}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={s.fieldLabel}>Numéro de licence FFBoxe *</Text>
            <TextInput
              style={[s.input, { marginBottom: 16 }, errors.numeroLicence && s.inputError]}
              placeholder="ex : 651289"
              placeholderTextColor="#C0C0C0"
              value={numeroLicence}
              onChangeText={(v) => { setNumeroLicence(v); setErrors((p) => ({ ...p, numeroLicence: false })); }}
              keyboardType="numeric"
              inputAccessoryViewID={Platform.OS === "ios" ? INPUT_ACCESSORY_ID : undefined}
              ref={numeroLicenceRef}
 returnKeyType="next"
 onSubmitEditing={() => poidsRef.current?.focus()}
            />

            <Text style={s.fieldLabel}>Photo de la licence *</Text>
            <TouchableOpacity
              style={[
                s.input,
                { height: 80, justifyContent: "center", alignItems: "center" },
                errors.photoLicence && s.inputError,
              ]}
              onPress={handleChangePhotoLicence}
            >
              {photoLicence ? (
                <Image
                  source={{ uri: photoLicence.uri }}
                  style={{ width: 60, height: 60, borderRadius: 8 }}
                />
              ) : (
                <Text style={{ color: "#C0C0C0", fontSize: 15 }}>
                  📷 Ajouter la photo de licence
                </Text>
              )}
            </TouchableOpacity>

            <Text style={s.sectionLabel}>COMPÉTITION</Text>
            <Text style={s.fieldLabel}>Niveau *</Text>
            <View style={[s.row, { marginBottom: 20 }]}>
              {NIVEAUX.map((n) => (
                <TouchableOpacity
                  key={n}
                  style={[
                    s.toggleBtn,
                    { flex: 1, marginHorizontal: 3 },
                    niveau === n && s.toggleBtnActive,
                    errors.niveau && s.toggleBtnError,
                  ]}
                  onPress={() => {
                    setNiveau(n);
                    setErrors((p) => ({ ...p, niveau: false }));
                  }}
                >
                  <Text
                    style={[s.toggleTxt, niveau === n && s.toggleTxtActive]}
                  >
                    {n}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={s.fieldLabel}>Poids (kg) *</Text>
            <TextInput
              style={[s.input, { marginBottom: 16 }, errors.poids && s.inputError]}
              placeholder="ex : 75"
              placeholderTextColor="#C0C0C0"
              value={poids}
              onChangeText={(v) => { setPoids(v); setErrors((p) => ({ ...p, poids: false })); }}
              keyboardType="numeric"
               ref={poidsRef}
 returnKeyType="done"
            />

            <Text style={s.sectionLabel}>PALMARÈS HORS HITTING</Text>
            <Text style={{ fontSize: 12, color: '#888', lineHeight: 17, marginBottom: 12 }}>
              Combats non enregistrés dans Hitting, y compris ceux d’avant votre arrivée. Les combats saisis dans l’application s’y ajoutent automatiquement dans les statistiques.
            </Text>
            <Text style={{ fontSize: 12, color: '#888', lineHeight: 17, marginBottom: 12 }}>
              Mettez 0 si le boxeur n'a jamais combattu.
            </Text>
            <View style={s.row}>
              <View style={{ flex: 1 }}>
                <Text style={s.fieldLabel}>Victoires *</Text>
                <TextInput
                  style={[s.input, errors.victoires && s.inputError]}
                  placeholder="0"
                  placeholderTextColor="#C0C0C0"
                  value={victoires}
                  onChangeText={(v) => { setVictoires(v); setErrors((p) => ({ ...p, victoires: false })); }}
                  keyboardType="numeric"
                />
              </View>
              <View style={{ width: 12 }} />
              <View style={{ flex: 1 }}>
                <Text style={s.fieldLabel}>Défaites *</Text>
                <TextInput
                  style={[s.input, errors.defaites && s.inputError]}
                  placeholder="0"
                  placeholderTextColor="#C0C0C0"
                  value={defaites}
                  onChangeText={(v) => { setDefaites(v); setErrors((p) => ({ ...p, defaites: false })); }}
                  keyboardType="numeric"
                />
              </View>
            </View>
            <View style={s.row}>
              <View style={{ flex: 1 }}>
                <Text style={s.fieldLabel}>Nuls *</Text>
                <TextInput
                  style={[s.input, errors.nuls && s.inputError]}
                  placeholder="0"
                  placeholderTextColor="#C0C0C0"
                  value={nuls}
                  onChangeText={(v) => { setNuls(v); setErrors((p) => ({ ...p, nuls: false })); }}
                  keyboardType="numeric"
                />
              </View>
              <View style={{ width: 12 }} />
              <View style={{ flex: 1 }}>
                <Text style={s.fieldLabel}>K.O *</Text>
                <TextInput
                  style={[s.input, errors.ko && s.inputError]}
                  placeholder="0"
                  placeholderTextColor="#C0C0C0"
                  value={ko}
                  onChangeText={(v) => { setKo(v); setErrors((p) => ({ ...p, ko: false })); }}
                  keyboardType="numeric"
                />
              </View>
            </View>

         {Object.keys(errors).some((k) => errors[k]) && (
  <View style={s.errorBanner}>
    <Text style={s.errorBannerTxt}>
      ⚠️ Merci de renseigner :{" "}
      {champsManquants(errors).join(", ")}
    </Text>
  </View>
)}
{Platform.OS === "ios" && (
  <InputAccessoryView nativeID={INPUT_ACCESSORY_ID}>
    <View style={s.accessoryBar}>
      <TouchableOpacity onPress={() => Keyboard.dismiss()}>
        <Text style={s.accessoryDoneTxt}>Terminé</Text>
      </TouchableOpacity>
    </View>
  </InputAccessoryView>
)}
<TouchableOpacity
  onPress={handleSubmit}
  activeOpacity={0.85}
  style={s.submitBtn}
  disabled={loading}
>
  <LinearGradient
    colors={["#EF5350", "#E53935"]}
    start={{ x: 0, y: 0 }}
    end={{ x: 1, y: 0 }}
    style={s.submitGradient}
  >
    {loading ? (
      <ActivityIndicator color="#fff" />
    ) : (
      <Text style={s.submitTxt}>
        {modeRenvoi ? "Renvoyer la demande" : "Enregistrer le boxeur"}
      </Text>
    )}
  </LinearGradient>
</TouchableOpacity>
            <View style={{ height: 32 }} />
          </ScrollView>
        </KeyboardAvoidingView>
      </Animated.View>

      {/* iOS : panneau de date en bas de l'écran, par-dessus le formulaire.
          Placé en absolu dans ce Modal plutôt que dans un second Modal,
          qui s'affiche mal par-dessus un Modal sur iOS. */}
      {Platform.OS === "ios" && showDatePicker && (
        <View style={StyleSheet.absoluteFill}>
          <Pressable style={s.backdrop} onPress={() => setShowDatePicker(false)} />
          <View style={s.datePanel}>
            <View style={s.datePanelHeader}>
              <TouchableOpacity onPress={() => setShowDatePicker(false)}>
                <Text style={s.datePanelAnnulerTxt}>Annuler</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={validerDateIos}>
                <Text style={s.datePanelValiderTxt}>Valider</Text>
              </TouchableOpacity>
            </View>
            <DateTimePicker
              value={dateTemp}
              mode="date"
              display="spinner"
              themeVariant="light"
              locale="fr-FR"
              maximumDate={new Date()}
              onChange={(event, selectedDate) => {
                if (selectedDate) setDateTemp(selectedDate);
              }}
            />
          </View>
        </View>
      )}
    </Modal>
  );
}

// ─────────────────────────────────────────────
// SCREEN PRINCIPAL
// ─────────────────────────────────────────────
export default function MesBoxeursScreen({ navigation, route }) {
  const { refreshNotifCount } = useNotifications();

  useFocusEffect(
    useCallback(() => {
      refreshNotifCount();
    }, []),
  );
  const [search, setSearch] = useState("");
  const [boxeurs, setBoxeurs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [sheetVisible, setSheetVisible] = useState(false);
  const [editSheetVisible, setEditSheetVisible] = useState(false);
  const [boxeurToEdit, setBoxeurToEdit] = useState(null);
  // Fiche refusée en cours de correction (saisie d'origine + id + motif)
  const [boxeurARenvoyer, setBoxeurARenvoyer] = useState(null);
  const [filterSexe, setFilterSexe] = useState(null);
  const [filterPoids, setFilterPoids] = useState(null);

  React.useEffect(() => {
  if (route.params?.openAddSheet) {
    setSheetVisible(true);
    navigation.setParams({ openAddSheet: false });
  }
}, [route.params?.openAddSheet]);

React.useEffect(() => {
  fetchBoxeurs();
}, []);

  // Un seul chargement à la fois (premier affichage, « Réessayer », retour sur l'écran).
  const chargementEnCours = useRef(false);

  // discret : rechargement au retour sur l'écran. Pas d'écran de chargement
  // (la liste, les filtres, la recherche et le défilement restent en place) ;
  // en cas d'échec, la liste affichée est gardée telle quelle.
  const fetchBoxeurs = async ({ discret = false } = {}) => {
    if (chargementEnCours.current) return;
    chargementEnCours.current = true;
    if (!discret) {
      setLoadError(null);
      setLoading(true);
    }
    const t0 = Date.now();

    // Filet de sécurité : si le fetch getBoxeurs se fige (réseau mobile
    // instable, cold start Cloud Function, Airtable lent…), on interrompt
    // au bout de 12 s au lieu de laisser le spinner tourner à l'infini.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      console.warn(
        "⏱️ [fetchBoxeurs] Timeout 12 s atteint → abort du fetch getBoxeurs",
      );
      controller.abort();
    }, 12000);

    try {
      console.log("① [fetchBoxeurs] début");
      const auth = getAuth();
      if (!auth.currentUser) {
        throw new Error(
          "Utilisateur non authentifié (auth.currentUser est null)",
        );
      }

      console.log("② [fetchBoxeurs] récupération de l'idToken…");
      const idToken = await withTimeout(
        auth.currentUser.getIdToken(),
        10000,
        "getIdToken",
      );

      console.log("③ [fetchBoxeurs] idToken OK, appel de getBoxeurs…");
      const response = await fetch(
        "https://europe-west9-hitting-23de9.cloudfunctions.net/getBoxeurs",
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${idToken}`,
            "Content-Type": "application/json",
          },
          signal: controller.signal,
        },
      );

      console.log("④ [fetchBoxeurs] réponse HTTP:", response.status);
      if (!response.ok) {
        throw new Error(`getBoxeurs a répondu ${response.status}`);
      }

      const data = await response.json();
      console.log(
        "⑤ [fetchBoxeurs] payload reçu — success =",
        data?.success,
        "· nb boxeurs =",
        data?.boxeurs?.length,
      );
      if (data.success) {
        const mapped = data.boxeurs.map((b) => ({
          id: b.id,
          // prenom et nomFamille gardés séparés ; nom = nom complet affiché
          ...nomsDuBoxeur(b.prenom, b.nom),
          sexe: b.sexe === "Femme" ? "F" : "H",
          categorie: b.categorie || "",
          poids: b.categoriePoids || "",
          kg: texteKg(b.poids),
          vic: b.vic || 0,
          def: b.def || 0,
          nuls: b.nuls || 0,
          ko: b.ko || 0,
          // Combats enregistrés sur Hitting (calculés par getBoxeurs)
          vicHitting: b.vicHitting || 0,
          defHitting: b.defHitting || 0,
          nulsHitting: b.nulsHitting || 0,
          koHitting: b.koHitting || 0,
          // Le serveur marque aussi les refusés `enAttente` (compatibilité
          // avec les anciennes versions) : ici une fiche refusée n'est que `refuse`.
          enAttente: (b.enAttente && !b.refuse) || false,
          refuse: b.refuse || false,
          motifRefus: b.motifRefus || "",
          // Fiche refusée : saisie d'origine telle que renvoyée par le
          // serveur, pour préremplir le formulaire de renvoi.
          saisie: b.refuse ? b : null,
          avatar:
            b.photo ||
            (b.sexe === "Femme"
              ? "https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=150&h=150&fit=crop&crop=face"
              : "https://images.unsplash.com/photo-1506794778202-cad84cf45f1d?w=150&h=150&fit=crop&crop=face"),
        }));
        setBoxeurs(mapped);
        setLoadError(null);
        console.log(`✅ [fetchBoxeurs] terminé en ${Date.now() - t0} ms`);
      } else {
        throw new Error(data.error || "getBoxeurs: success = false");
      }
    } catch (error) {
      const aborted = error?.name === "AbortError";
      console.error(
        `❌ [fetchBoxeurs] échec après ${Date.now() - t0} ms:`,
        aborted
          ? "requête interrompue (timeout réseau 12 s)"
          : error?.message || error,
      );
      // Rechargement discret : on garde la liste affichée, sans écran d'erreur.
      if (!discret) {
        setLoadError(
          aborted
            ? "Impossible de charger le formulaire, réessayez."
            : "Impossible de charger vos boxeurs, réessayez.",
        );
      }
    } finally {
      clearTimeout(timeoutId);
      chargementEnCours.current = false;
      if (!discret) setLoading(false);
    }
  };

  // Retour sur l'écran (après la fiche d'un boxeur, par exemple) : la liste est
  // rechargée discrètement, pour ne pas préremplir une modification avec des
  // valeurs périmées. Pas au premier affichage (déjà chargé ci-dessus), ni
  // pendant qu'une feuille d'ajout, de correction ou de modification est
  // ouverte. Les états sont lus dans une ref : le rechargement n'a lieu qu'au
  // retour sur l'écran, jamais quand une feuille s'ouvre ou se ferme.
  const etatEcran = useRef({});
  etatEcran.current = {
    fetchBoxeurs,
    feuilleOuverte:
      sheetVisible || editSheetVisible || !!boxeurARenvoyer || !!route.params?.openAddSheet,
  };
  const premierFocus = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (premierFocus.current) {
        premierFocus.current = false;
        return;
      }
      if (etatEcran.current.feuilleOuverte) return;
      etatEcran.current.fetchBoxeurs({ discret: true });
    }, []),
  );

  const categoriesPoidsDisponibles = [
    ...new Set(boxeurs.map((b) => b.poids).filter(Boolean)),
  ];

  // Après un changement de poids, la catégorie filtrée peut ne plus exister :
  // le filtre est alors ignoré, sinon la liste paraîtrait vide.
  const filtrePoidsActif = categoriesPoidsDisponibles.includes(filterPoids) ? filterPoids : null;

  const filteredBoxeurs = boxeurs.filter((b) => {
    const matchSearch = b.nom.toLowerCase().includes(search.toLowerCase());
    const matchSexe = !filterSexe || b.sexe === filterSexe;
    const matchPoids = !filtrePoidsActif || b.poids === filtrePoidsActif;
    return matchSearch && matchSexe && matchPoids;
  });
  const handleAddBoxeur = (newBoxeur) => {
    setBoxeurs((prev) => [newBoxeur, ...prev]);
  };
  const handleEditBoxeur = (boxer) => {
    setBoxeurToEdit(boxer);
    setEditSheetVisible(true);
  };
  const handleSaveBoxeur = (updatedBoxeur) => {
    setBoxeurs((prev) =>
      prev.map((b) => (b.id === updatedBoxeur.id ? updatedBoxeur : b)),
    );
  };

  if (loading || loadError) {
    return (
      <View
        style={[
          s.container,
          { justifyContent: "center", alignItems: "center", padding: 32 },
        ]}
      >
        {loading ? (
          <>
            <ActivityIndicator size="large" color="#E53935" />
            <Text
              style={{
                marginTop: 16,
                color: "#999",
                fontSize: 13,
                fontWeight: "600",
              }}
            >
              Chargement…
            </Text>
          </>
        ) : (
          <>
            <Text style={{ fontSize: 40, marginBottom: 12 }}>⚠️</Text>
            <Text
              style={{
                fontSize: 15,
                fontWeight: "700",
                color: "#333",
                textAlign: "center",
                marginBottom: 8,
              }}
            >
              {loadError}
            </Text>
            <Text
              style={{
                fontSize: 13,
                color: "#999",
                textAlign: "center",
                marginBottom: 20,
              }}
            >
              Vous pouvez quand même ajouter un boxeur.
            </Text>
            <TouchableOpacity
              onPress={fetchBoxeurs}
              style={{
                backgroundColor: "#E53935",
                paddingHorizontal: 24,
                paddingVertical: 12,
                borderRadius: 12,
              }}
            >
              <Text style={{ color: "#fff", fontWeight: "800", fontSize: 14 }}>
                Réessayer
              </Text>
            </TouchableOpacity>
          </>
        )}

        {/* Le formulaire d'ajout n'a pas besoin de la liste des boxeurs :
            il reste accessible même pendant le chargement ou en cas d'échec. */}
        <AddBoxeurSheet
          visible={sheetVisible}
          onClose={() => setSheetVisible(false)}
          onAdd={handleAddBoxeur}
        />
      </View>
    );
  }



  return (
    <View style={s.container}>
      <StatusBar
        barStyle="light-content"
        translucent
        backgroundColor="transparent"
      />
      <View style={s.heroWrap}>
        <Image
          source={{
            uri: "https://images.unsplash.com/photo-1549719386-74dfcbf7dbed?w=800&h=400&fit=crop",
          }}
          style={s.heroImage}
        />
        <LinearGradient
          colors={["rgba(0,0,0,0.05)", "rgba(0,0,0,0.6)"]}
          style={s.heroOverlay}
        />
      </View>
      <View style={s.body}>
        <View style={s.searchRow}>
          <View style={s.searchBar}>
            <TextInput
              style={s.searchInput}
              placeholder="Rechercher un boxeur"
              placeholderTextColor="#999"
              value={search}
              onChangeText={setSearch}
            />
            <TouchableOpacity style={s.searchIconBtn}>
              <Text style={s.searchIconTxt}>🔍</Text>
            </TouchableOpacity>
          </View>
        
        </View>
        <ScrollView
          horizontal
          style={s.filtersScroll}
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={s.filtersRow}
        >
          <TouchableOpacity
            style={[s.chip, !filterSexe && !filtrePoidsActif && s.chipActive]}
            onPress={() => {
              setFilterSexe(null);
              setFilterPoids(null);
            }}
          >
            <Text
              style={[
                s.chipTxt,
                !filterSexe && !filtrePoidsActif && s.chipTxtActive,
              ]}
            >
              Tous
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[s.chip, filterSexe === "H" && s.chipActive]}
            onPress={() => setFilterSexe(filterSexe === "H" ? null : "H")}
          >
            <Text style={[s.chipTxt, filterSexe === "H" && s.chipTxtActive]}>
              Hommes
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[s.chip, filterSexe === "F" && s.chipActive]}
            onPress={() => setFilterSexe(filterSexe === "F" ? null : "F")}
          >
            <Text style={[s.chipTxt, filterSexe === "F" && s.chipTxtActive]}>
              Femmes
            </Text>
          </TouchableOpacity>

          {categoriesPoidsDisponibles.map((cat) => (
            <TouchableOpacity
              key={cat}
              style={[s.chip, filterPoids === cat && s.chipActive]}
              onPress={() => setFilterPoids(filterPoids === cat ? null : cat)}
            >
              <Text style={[s.chipTxt, filterPoids === cat && s.chipTxtActive]}>
                {cat}
              </Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
        <ScrollView
          style={s.listScroll}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={s.listContent}
        >
          {filteredBoxeurs.map((boxer) => (
            <BoxerCard
              key={boxer.id}
              boxer={boxer}
              onEdit={handleEditBoxeur}
              onPress={(b) => navigation.navigate("FicheBoxeur", { boxer: b })}
              onResume={(b) =>
                setBoxeurARenvoyer({ ...b.saisie, id: b.id, motifRefus: b.motifRefus })
              }
            />
          ))}
          {filteredBoxeurs.length === 0 && (
            <View style={s.emptyState}>
              <Text style={s.emptyEmoji}>🥊</Text>
              <Text style={s.emptyTxt}>Aucun boxeur trouvé</Text>
            </View>
          )}
          <View style={{ height: 90 }} />
        </ScrollView>
      </View>
      
      <AddBoxeurSheet
  visible={sheetVisible}
  onClose={() => setSheetVisible(false)}
  onAdd={handleAddBoxeur}
/>
{/* Reprise d'une fiche refusée : même formulaire, prérempli */}
<AddBoxeurSheet
  visible={!!boxeurARenvoyer}
  boxeurARenvoyer={boxeurARenvoyer}
  onClose={() => setBoxeurARenvoyer(null)}
  onResent={fetchBoxeurs}
/>
<EditBoxeurSheet
  visible={editSheetVisible}
  onClose={() => setEditSheetVisible(false)}
  boxer={boxeurToEdit}
  onSave={handleSaveBoxeur}
/>
      
    </View>
  );
}

const HEADER_HEIGHT = 220;
const SHEET_HEIGHT = height * 0.9;

const s = StyleSheet.create({
  filtersScroll: { flexGrow: 0, flexShrink: 0 },
  listScroll: { flex: 1 },
  container: { flex: 1, backgroundColor: "#fff" },
  heroWrap: { width: "100%", height: HEADER_HEIGHT },
  heroImage: { width: "100%", height: "100%", resizeMode: "cover" },
  heroOverlay: { ...StyleSheet.absoluteFillObject },
  body: {
    flex: 1,
    marginTop: -10,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    backgroundColor: "#fff",
    overflow: "hidden",
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 18,
    paddingTop: 18,
    paddingBottom: 10,
    gap: 12,
  },
  searchBar: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#F5F5F5",
    borderRadius: 12,
    paddingHorizontal: 14,
    height: 46,
    borderWidth: 1,
    borderColor: "#ECECEC",
  },
  searchInput: { flex: 1, fontSize: 15, color: "#222", fontWeight: "400" },
  searchIconBtn: { padding: 4 },
  searchIconTxt: { fontSize: 16 },
  filterBtn: {
    width: 46,
    height: 46,
    borderRadius: 12,
    backgroundColor: "#F5F5F5",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#ECECEC",
  },
  filterIcon: { fontSize: 20, color: "#555" },
  listContent: { paddingHorizontal: 18, paddingTop: 6 },
  card: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#fff",
    borderRadius: 16,
    padding: 14,
    marginBottom: 14,
    borderLeftWidth: 4,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 3,
    borderWidth: 0.5,
    borderColor: "#F0F0F0",
  },
  avatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: "#E0E0E0",
    marginRight: 12,
  },
  cardInfo: { flex: 1 },
  cardName: { fontSize: 16, fontWeight: "800", color: "#111", marginBottom: 2 },
  cardMeta: { fontSize: 12, color: "#888", fontWeight: "500", marginBottom: 8 },
  statsRow: { flexDirection: "row", gap: 16 },
  statItem: { alignItems: "center" },
  statVal: { fontSize: 17, fontWeight: "900", color: "#111", lineHeight: 20 },
  statLbl: {
    fontSize: 12,
    fontWeight: "600",
    color: "#757575", // 4,61:1 sur blanc
    letterSpacing: 0.5,
    marginTop: 1,
  },
  editBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    alignSelf: "flex-start",
    marginTop: 4,
  },
  editIcon: { fontSize: 14 },
  emptyState: { alignItems: "center", paddingTop: 60 },
  emptyEmoji: { fontSize: 48, marginBottom: 12 },
  emptyTxt: { fontSize: 16, color: "#999", fontWeight: "600" },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(0,0,0,0.5)",
  },
  sheet: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    height: SHEET_HEIGHT,
    backgroundColor: "#fff",
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.15,
    shadowRadius: 20,
    elevation: 20,
  },
  handleBar: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: "#E0E0E0",
    alignSelf: "center",
    marginTop: 12,
    marginBottom: 4,
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: 0.5,
    borderBottomColor: "#F0F0F0",
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "#F5F5F5",
    alignItems: "center",
    justifyContent: "center",
  },
  closeBtnTxt: { fontSize: 14, color: "#555", fontWeight: "700" },
  sheetTitle: {
    fontSize: 17,
    fontWeight: "800",
    color: "#111",
    letterSpacing: 0.2,
  },
  sheetBody: { paddingHorizontal: 20, paddingTop: 20 },
  photoBtn: {
    alignSelf: "center",
    marginBottom: 24,
    shadowColor: "#3949AB",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 6,
  },
  photoBtnInner: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  photoIcon: { fontSize: 22, color: "#fff" },
  photoLabel: {
    fontSize: 11,
    color: "#fff",
    fontWeight: "700",
    marginTop: 2,
    letterSpacing: 0.3,
  },
  boxeurPhotoSection: { alignItems: "center", marginBottom: 24 },
  boxeurPhotoContainer: { position: "relative", width: 90, height: 90 },
  boxeurPhotoLabel: {
    fontSize: 12,
    color: "#9E9E9E",
    fontWeight: "600",
    marginTop: 8,
  },
  boxeurPhoto: {
    width: 90,
    height: 90,
    borderRadius: 45,
    backgroundColor: "#E0E0E0",
  },
  boxeurPhotoEmpty: { backgroundColor: "#E0E0E0" },
  boxeurPhotoError: { borderWidth: 2, borderColor: "#EF5350", backgroundColor: "#FFF5F5" },
  boxeurPhotoEditBadge: {
    position: "absolute",
    bottom: 0,
    right: 0,
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: "#007AFF",
    justifyContent: "center",
    alignItems: "center",
    borderWidth: 2,
    borderColor: "#FFFFFF",
  },
  avatarEditIcon: { fontSize: 12, color: "#FFFFFF" },
  sectionLabel: {
    fontSize: 11,
    fontWeight: "800",
    color: "#9E9E9E",
    letterSpacing: 1.2,
    marginBottom: 12,
    marginTop: 4,
  },
  fieldLabel: {
    fontSize: 14,
    fontWeight: "600",
    color: "#333",
    marginBottom: 8,
  },
  input: {
    height: 48,
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: "#ECECEC",
    backgroundColor: "#FAFAFA",
    paddingHorizontal: 14,
    fontSize: 15,
    color: "#111",
    marginBottom: 16,
  },
  inputError: { borderColor: "#EF5350", backgroundColor: "#FFF5F5" },
  datePanel: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: "#fff",
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingBottom: 34,
  },
  datePanelHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: "#F0F0F0",
  },
  datePanelAnnulerTxt: { fontSize: 16, color: "#888" },
  datePanelValiderTxt: { fontSize: 16, fontWeight: "700", color: "#E53935" },
  dateRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginBottom: 16,
  },
  calendarBtn: {
    width: 48,
    height: 48,
    borderRadius: 12,
    backgroundColor: "#F5F5F5",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1.5,
    borderColor: "#ECECEC",
  },
  calendarIcon: { fontSize: 20 },
  row: { flexDirection: "row", alignItems: "flex-start" },
  toggleBtn: {
    height: 44,
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: "#ECECEC",
    backgroundColor: "#FAFAFA",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
  },
  toggleBtnActive: { backgroundColor: "#3949AB", borderColor: "#3949AB" },
  toggleBtnError: { borderColor: "#EF5350" },
  toggleTxt: { fontSize: 14, fontWeight: "600", color: "#555" },
  toggleTxtActive: { color: "#fff" },
  chipBtn: {
    height: 36,
    paddingHorizontal: 14,
    borderRadius: 18,
    borderWidth: 1.5,
    borderColor: "#ECECEC",
    backgroundColor: "#FAFAFA",
    alignItems: "center",
    justifyContent: "center",
    marginRight: 8,
  },
  chipBtnActive: { backgroundColor: "#3949AB", borderColor: "#3949AB" },
  chipTxt: { fontSize: 13, fontWeight: "600", color: "#555" },
  chipTxtActive: { color: "#fff" },
  submitBtn: {
    borderRadius: 14,
    overflow: "hidden",
    shadowColor: "#E53935",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 10,
    elevation: 6,
  },
  submitGradient: {
    height: 54,
    alignItems: "center",
    justifyContent: "center",
  },
  submitTxt: {
    fontSize: 16,
    fontWeight: "800",
    color: "#fff",
    letterSpacing: 0.3,
  },
  filtersRow: { paddingHorizontal: 18, paddingBottom: 12, gap: 8 },
  chip: {
    height: 36,
    paddingHorizontal: 16,
    borderRadius: 18,
    backgroundColor: "#F5F5F5",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#ECECEC",
  },
  chipActive: { backgroundColor: "#111", borderColor: "#111" },
  chipTxt: { fontSize: 13, fontWeight: "700", color: "#555" },
  chipTxtActive: { color: "#fff" },
  errorBanner: {
    backgroundColor: "#FFF5F5",
    borderWidth: 1,
    borderColor: "#EF5350",
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 14,
    marginBottom: 16,
  },
  errorBannerTxt: {
    color: "#D32F2F",
    fontSize: 13,
    fontWeight: "600",
  },
  // Fiche en attente de validation : couleurs « attente » du design system (5,36:1)
  attenteBadge: {
    backgroundColor: "#FFF3D1",
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderWidth: 1,
    borderColor: "#8A5A00",
  },
  attenteBadgeTxt: { fontSize: 12, fontWeight: "700", color: "#8A5A00" },
  // Fiche refusée : badge et motif sur la carte, bandeau dans le formulaire
  refuseBadge: {
    backgroundColor: "#FFEBEE",
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderWidth: 1,
    borderColor: "#E53935",
  },
  refuseBadgeTxt: { fontSize: 10, fontWeight: "700", color: "#E53935" },
  refuseMotif: { fontSize: 12, color: "#C62828", marginTop: 4, lineHeight: 16 },
  refuseAction: { fontSize: 11, fontWeight: "700", color: "#E53935", marginTop: 4, marginBottom: 6 },
  refuseBanner: {
    backgroundColor: "#FFF5F5",
    borderWidth: 1,
    borderColor: "#EF5350",
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 14,
    marginBottom: 16,
  },
  refuseBannerTitle: { color: "#D32F2F", fontSize: 13, fontWeight: "800", marginBottom: 4 },
  refuseBannerTxt: { color: "#B71C1C", fontSize: 13, lineHeight: 18 },
  refuseBannerHint: { color: "#888", fontSize: 12, marginTop: 6 },
  accessoryBar: {
  flexDirection: "row",
  justifyContent: "flex-end",
  paddingHorizontal: 16,
  paddingVertical: 8,
  backgroundColor: "#F5F5F5",
  borderTopWidth: 0.5,
  borderTopColor: "#E0E0E0",
},
accessoryDoneTxt: {
  fontSize: 16,
  fontWeight: "700",
  color: "#007AFF",
},
});

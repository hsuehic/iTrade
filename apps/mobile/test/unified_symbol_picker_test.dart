// Regression tests for the shared symbol-picker bottom sheet.
//
// Covers the two production bugs fixed in this change:
//
// 1. Search input rendered in REVERSE order + keyboard backspace no-op:
//    the search TextField used `TextEditingController(text: _query)`
//    created inline in build(), so every setState re-instantiated the
//    controller with a fresh (collapsed-at-0) selection, fighting the
//    platform's composing state. The fix keeps ONE persistent controller
//    on the State.
//
// 2. wldusdc perp missing from the place-order list: client-side top-200
//    volume cap dropped pairs ranked below 200 (WLDUSDC ~rank 243). The
//    service now returns the full sorted board; the picker test seeds
//    >200 items to prove the sheet renders long tails.

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:ihsueh_itrade/widgets/unified_symbol_picker.dart';

List<SymbolPickerItem> _items(int count, {String marketType = 'perpetual'}) =>
    List.generate(
      count,
      (i) => SymbolPickerItem(
        symbol: 'COIN$i/USDC:USDC',
        marketType: marketType,
        exchange: 'binance',
        price: 1.0 + i,
      ),
    );

Future<void> _openSheet(
  WidgetTester tester, {
  List<SymbolPickerItem> items = const [],
  String initialSymbol = '',
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (context) => Center(
            child: ElevatedButton(
              onPressed: () => UnifiedSymbolPicker.show(
                context: context,
                title: 'Select Trading Pair',
                exchange: 'binance',
                items: items,
                initialSymbol: initialSymbol,
              ),
              child: const Text('open'),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('open'));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('typing keeps characters in order and backspace works',
      (tester) async {
    await _openSheet(tester);

    final field = find.byType(TextField);
    expect(field, findsOneWidget);

    // Type "wld" one character at a time; each entry triggers a setState
    // via the controller listener. With the old inline-controller bug the
    // rebuilt field reset its selection to 0 and the visible text ended up
    // reversed ("dlw").
    await tester.enterText(field, 'w');
    await tester.pump();
    await tester.enterText(field, 'wl');
    await tester.pump();
    await tester.enterText(field, 'wld');
    await tester.pump();

    final controller =
        tester.widget<TextField>(field).controller as TextEditingController;
    expect(controller.text, 'wld');

    // Backspace: enterText simulates the platform replacing the composing
    // value; with a persistent controller the deletion must stick.
    await tester.enterText(field, 'wl');
    await tester.pump();
    expect(controller.text, 'wl');

    // Clear (X) button resets both the field and the filter state.
    await tester.tap(find.byIcon(Icons.clear));
    await tester.pump();
    expect(controller.text, '');
  });

  testWidgets('controller is NOT recreated on rebuild (regression)',
      (tester) async {
    // Mixed market types so the All/Spot/Perp filter chips render and can
    // trigger sheet rebuilds without touching the text field.
    final mixed = [
      ..._items(5, marketType: 'spot'),
      ..._items(5, marketType: 'perpetual'),
    ];
    await _openSheet(tester, items: mixed);

    final field = find.byType(TextField);
    await tester.enterText(field, 'a');
    await tester.pump();

    final before =
        tester.widget<TextField>(field).controller as TextEditingController;

    // Trigger rebuilds of the sheet WITHOUT touching the text: switch the
    // market-type filter. The controller instance must survive — the old
    // code constructed a new one inside build() on every setState.
    await tester.tap(find.text('Spot'));
    await tester.pump();
    await tester.tap(find.text('All'));
    await tester.pump();

    final after =
        tester.widget<TextField>(field).controller as TextEditingController;
    expect(after.text, 'a');
    expect(identical(before, after), isTrue);
  });

  testWidgets('long-tail pairs beyond the old 200 cap render and are found',
      (tester) async {
    final items = _items(250);
    await _openSheet(tester, items: items);

    // The header count reflects ALL loaded items (no client-side cap).
    expect(find.text('250 pairs'), findsOneWidget);

    // A pair ranked #243 (the WLDUSDC position when the bug hit) is
    // findable via search.
    final field = find.byType(TextField);
    await tester.enterText(field, 'coin243');
    await tester.pumpAndSettle();

    // Display text is the exchange-native form (Binance: COIN243USDC).
    expect(find.text('COIN243USDC'), findsOneWidget);
  });

  testWidgets('initialSymbol seeds the search box once without resetting',
      (tester) async {
    await _openSheet(
      tester,
      items: _items(5),
      initialSymbol: 'COIN3',
    );

    final field = find.byType(TextField);
    final controller =
        tester.widget<TextField>(field).controller as TextEditingController;
    expect(controller.text, 'COIN3');

    // The prefilled filter is applied to the visible list.
    expect(find.text('COIN3USDC'), findsOneWidget);
  });
}

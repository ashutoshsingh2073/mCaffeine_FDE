# Baseline: unchanged parser on the 5 new layouts

Run before any parser change (`node test/fixtures/new-layouts/generate.js`, then the comparison). Kept as an honest record.

```
A_boxed_grid_header_and_table.pdf: 3 problem(s)
    L1: sku="090121 KA-501" qty="120 Nos"
    L2: sku="170114 KA-517" qty="40 Box"
    L3: sku="151319 KA-530" qty="75 Btl"
B_right_info_block_description_first.pdf: 9 problem(s)
    po_number: got "" want "PB-26-7781"
    po_date: got "" want "2027-02-02"
    vendor_name: got "" want "Shree Ganesh Traders"
    total: got "" want 203250
    line count: got 5 want 4
    L1: sku="" price="SG-1001 Rs. 85.00"
    L2: sku="" price="SG-1007 Rs. 64.50"
    L3: sku="" price="SG-1012 Rs. 245.00"
    L4: sku="" price="SG-1020 Rs. 129.00"
C_landscape_two_pages_mrp_column.pdf: 21 problem(s)
    line count: got 22 want 20
    L1: desc="Neem Face Wash 100ml 6 x 100ml" qty="81.00 60" price="45.00 2,700.00" total=""
    L2: desc="Tulsi Hand Wash 200ml 12 x 200ml" qty="106.00 75" price="58.75 4,406.25" total=""
    L3: desc="Herbal Shampoo 75g 18 x 75g" qty="131.00 90" price="72.50 6,525.00" total=""
    L4: desc="Lemon Body Wash 50g 6 x 50g" qty="155.00 105" price="86.25 9,056.25" total=""
    L5: desc="Sandal Soap 100ml 12 x 100ml" qty="180.00 120" price="100.00 12,000.00" total=""
    L6: desc="Aloe Face Gel 200ml 18 x 200ml" qty="205.00 135" price="113.75 15,356.25" total=""
    L7: desc="Hair Oil Amla 75g 6 x 75g" qty="230.00 150" price="127.50 19,125.00" total=""
    L8: desc="Lip Balm Kokum 50g 12 x 50g" qty="254.00 165" price="141.25 23,306.25" total=""
    ... +12 more
D_label_above_value_boxes_kg_quantities.pdf: 4 problem(s)
    vendor_name: got "" want "Sahyadri Valley Farms"
    L1: qty="12.500 640.00" price=""
    L2: qty="250.000 92.00" price=""
    L3: qty="8.750 1,480.00" price=""
E_typewriter_single_text_lines.pdf: 4 problem(s)
    line count: got 5 want 3
    L1: sku="-------------------------------------------------------------------------------------" desc="" qty="" price="" total=""
    L2: sku="1 PK-77 Kraft Shipper Box 12x8x6" desc="" qty="1,000 Nos" price="18.40" total="18,400.00"
    L3: sku="2 PK-81 Bubble Wrap Roll 1m x 50m" desc="" qty="40 Roll" price="1,125.00" total="45,000.00"

0/5 files fully correct
```
